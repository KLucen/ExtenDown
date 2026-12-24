import type { Heading, Nodes, Paragraph, PhrasingContent, RootContent, TableCell } from 'mdast';
import { decodeString } from 'micromark-util-decode-string';
import { buildSourceCommandPatch, type EditorFormattingActionId, type EditorSelection, type SourcePatch } from './editor-commands.ts';
import { parseMarkdownSnapshot, type MarkdownSnapshot } from './markdown-snapshot.ts';
import { encodePreviewEdgeWhitespace } from './preview-inline-text.ts';
import { escapeReaderPlainText } from './reader-edit.ts';

type TextBlock = Heading | Paragraph | TableCell;
type InlineFormat = 'bold' | 'italic' | 'underline' | 'highlight' | 'strike' | 'inline-code' | 'link';

interface Span {
  readonly start: number;
  readonly end: number;
}

interface PreviewTextBlock {
  readonly node: TextBlock;
  readonly top: RootContent;
}

interface ReplacementRange extends Span {
  readonly wholeStyle?: InlinePart;
}

interface InlinePart {
  readonly source: Span;
  readonly visible: Span;
  readonly kind: 'text' | 'styled' | 'protected';
  readonly children?: readonly InlinePart[];
  readonly exact?: boolean;
  readonly boundaries?: readonly (number | undefined)[];
  readonly format?: InlineFormat;
  readonly destination?: string;
}

export interface MappedPreviewSelection {
  readonly inline?: EditorSelection;
  readonly replace?: EditorSelection;
  readonly block: EditorSelection;
  readonly kind: TextBlock['type'];
  readonly topLevel: boolean;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function sourceSpan(node: Nodes): Span | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? undefined : { start, end };
}

function textBlockAt(node: Nodes, offset: number): TextBlock | undefined {
  const span = sourceSpan(node);
  if (!span || offset < span.start || offset >= span.end) return;
  if (span.start === offset && (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell')) {
    return node;
  }
  if ('children' in node) {
    for (const child of node.children) {
      const block = textBlockAt(child, offset);
      if (block) return block;
    }
  }
}

function findPreviewTextBlock(snapshot: MarkdownSnapshot, offset: number): PreviewTextBlock | undefined {
  for (const top of snapshot.root.children) {
    const node = textBlockAt(top, offset);
    if (node) return { node, top };
  }
}

function textBoundaries(raw: string, value: string, offset: number): (number | undefined)[] | undefined {
  const output = [offset];
  let decoded = '';
  const appendLiteral = (literal: string, start: number) => {
    for (let index = 0; index < literal.length; index += 1) output[decoded.length + index + 1] = offset + start + index + 1;
    decoded += literal;
  };
  let previous = 0;
  // The parser removes continuation prefixes from quoted and indented text.
  // Source offsets are safe only when the entire leaf can be decoded directly.
  for (const match of raw.matchAll(/\\[!-/:-@[-`{-~]|&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});|\r\n?|\n/gu)) {
    appendLiteral(raw.slice(previous, match.index), previous);
    const rendered = match[0][0] === '\r' || match[0][0] === '\n' ? '\n' : decodeString(match[0]);
    previous = match.index + match[0].length;
    if (rendered === match[0]) appendLiteral(rendered, match.index);
    else {
      decoded += rendered;
      output[decoded.length] = offset + previous;
    }
  }
  appendLiteral(raw.slice(previous), previous);
  return decoded === value ? output : undefined;
}

function inlineMap(children: readonly PhrasingContent[], body: string) {
  const text: string[] = [];
  let cursor = 0;
  function visit(nodes: readonly PhrasingContent[]): InlinePart[] | undefined {
    const parts: InlinePart[] = [];
    const open: { tag: string; source: Span; visibleStart: number; children: InlinePart[] }[] = [];
    const output = () => open.at(-1)?.children ?? parts;
    const appendText = (value: string) => { text.push(value); cursor += value.length; };
    for (const node of nodes) {
      const source = sourceSpan(node);
      if (!source) return;
      const start = cursor;
      if (node.type === 'html') {
        const tag = /^<(\/)?(u|mark)>$/iu.exec(node.value);
        if (!tag) return;
        if (!tag[1]) open.push({ tag: tag[2].toLowerCase(), source, visibleStart: start, children: [] });
        else {
          const opening = open.pop();
          if (!opening || opening.tag !== tag[2].toLowerCase()) return;
          output().push({ source: { start: opening.source.start, end: source.end },
            visible: { start: opening.visibleStart, end: cursor }, kind: 'styled', children: opening.children,
            format: opening.tag === 'u' ? 'underline' : 'highlight' });
        }
        continue;
      }
      if (node.type === 'text') {
        const value = node.value.replace(/\r\n?/gu, '\n');
        appendText(value);
        const raw = body.slice(source.start, source.end);
        const exact = raw === value;
        const boundaries = exact ? undefined : textBoundaries(raw, value, source.start);
        output().push({ source, visible: { start, end: cursor }, kind: 'text', exact, boundaries });
      } else if (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete') {
        const children = visit(node.children);
        if (!children) return;
        const format = node.type === 'emphasis' ? 'italic' : node.type === 'delete' ? 'strike' :
          node.data?.hName === 'mark' ? 'highlight' : 'bold';
        output().push({ source, visible: { start, end: cursor }, kind: 'styled', children, format });
      } else if (node.type === 'link' || node.type === 'linkReference') {
        const children = visit(node.children);
        if (!children) return;
        output().push({ source, visible: { start, end: cursor }, kind: 'protected', format: 'link', children,
          destination: node.type === 'link' ? node.url : undefined });
      } else {
        if (node.type === 'inlineCode') appendText(node.value);
        else if (node.type !== 'break' && node.type !== 'image' && node.type !== 'imageReference') return;
        output().push({ source, visible: { start, end: cursor }, kind: 'protected',
          format: node.type === 'inlineCode' ? 'inline-code' : undefined });
      }
    }
    return open.length ? undefined : parts;
  }
  const parts = visit(children);
  return parts && { parts, text: text.join('') };
}

function textBoundary(part: InlinePart, index: number): number | undefined {
  const relative = index - part.visible.start;
  return part.exact ? part.source.start + relative : part.boundaries?.[relative];
}

function inlineRange(parts: readonly InlinePart[], start: number, end: number): Span | undefined {
  const selected = parts.filter(part => part.visible.end > start && part.visible.start < end);
  // A selection contained by a style edits its content. When the selection
  // spans siblings, the source range must include each intervening style whole.
  if (selected.length === 1 && selected[0].kind === 'styled') return inlineRange(selected[0].children!, start, end);
  let first: number | undefined;
  let last: number | undefined;
  for (const part of selected) {
    const from = Math.max(start, part.visible.start);
    const to = Math.min(end, part.visible.end);
    if (part.kind === 'protected') return;
    if (part.kind === 'styled' && (from !== part.visible.start || to !== part.visible.end ||
      !inlineRange(part.children!, from, to))) return;
    const sourceStart = part.kind === 'text' ? textBoundary(part, from) : part.source.start;
    const sourceEnd = part.kind === 'text' ? textBoundary(part, to) : part.source.end;
    if (sourceStart === undefined || sourceEnd === undefined || last !== undefined && sourceStart !== last) return;
    first ??= sourceStart;
    last = sourceEnd;
  }
  return first === undefined || last === undefined ? undefined : { start: first, end: last };
}

function replaceRange(parts: readonly InlinePart[], start: number, end: number): ReplacementRange | undefined {
  const part = parts.find(part => part.visible.start <= start && part.visible.end >= end);
  if (!part || part.kind === 'protected') return;
  if (part.children) {
    const range = replaceRange(part.children, start, end);
    return range && start === part.visible.start && end === part.visible.end ? { ...range, wholeStyle: part } : range;
  }
  const from = textBoundary(part, start);
  const to = textBoundary(part, end);
  return from === undefined || to === undefined ? undefined : { start: from, end: to };
}

/** Map DOM UTF-16 offsets to the exact editor buffer, including any BOM. */
export function mapPreviewTextSelection(snapshot: MarkdownSnapshot, blockStart: number, visibleText: string,
  selection: EditorSelection): MappedPreviewSelection | undefined {
  const { start, end, direction } = selection;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > visibleText.length) return;
  const segments = graphemes.segment(visibleText);
  if (segments.containing(start)?.index !== start || (end !== visibleText.length && segments.containing(end)?.index !== end)) return;
  const match = findPreviewTextBlock(snapshot, blockStart);
  if (!match) return;
  const { node, top } = match;
  const block = sourceSpan(top);
  if (!block) return;
  const mapped = inlineMap(node.children, snapshot.body);
  if (!mapped || mapped.text !== visibleText) return;
  const result = (span: Span): EditorSelection => ({ start: span.start + snapshot.bomOffset, end: span.end + snapshot.bomOffset, direction });
  const singleLine = !/[\r\n]/u.test(visibleText.slice(start, end));
  const inline = singleLine ? inlineRange(mapped.parts, start, end) : undefined;
  const replace = inline && (node.type !== 'heading' || start !== 0 || end !== visibleText.length)
    ? replaceRange(mapped.parts, start, end) : undefined;
  return { inline: inline && result(inline), replace: replace && result(replace), block: result(block),
    kind: node.type, topLevel: node === top };
}

function sameMarkdownOutsideBlock(original: MarkdownSnapshot, candidate: MarkdownSnapshot, blockStart: number) {
  const structure = (snapshot: MarkdownSnapshot) => JSON.stringify(snapshot.root, function (key, value) {
    if (key === 'position') return undefined;
    if (key === 'children' && this.position?.start.offset === blockStart &&
      (this.type === 'heading' || this.type === 'paragraph' || this.type === 'tableCell')) return [];
    return value;
  });
  return structure(original) === structure(candidate);
}

function inlineStructure(parts: readonly InlinePart[], body: string, omit?: InlinePart, remove?: InlinePart): string {
  return parts.map(part => {
    if (part.kind === 'text' || part === remove) return '';
    if (part === omit) return inlineStructure(part.children ?? [], body);
    if (part.kind === 'protected') return JSON.stringify(['protected', body.slice(part.source.start, part.source.end)]);
    return JSON.stringify([part.format, inlineStructure(part.children ?? [], body, omit, remove)]);
  }).join('');
}

function formatsAt(parts: readonly InlinePart[], format: InlineFormat, selection: EditorSelection): InlinePart[] {
  return parts.flatMap(part => {
    const contained = part.visible.start <= selection.start && part.visible.end >= selection.end;
    if (!contained) return [];
    return [...(part.format === format ? [part] : []), ...formatsAt(part.children ?? [], format, selection)];
  });
}

function markdownLinkDestination(raw?: string): string | undefined {
  const destination = raw?.trim();
  if (!destination || /[\u0000-\u001f\u007f\uD800-\uDFFF\\]/u.test(destination) ||
    /^(?:%2f|%5c|[\\/])/iu.test(destination)) return;
  if (/^[a-z][a-z\d+.-]*:/iu.test(destination)) {
    if (!/^https?:\/\//iu.test(destination)) return;
    try { new URL(destination); } catch { return; }
  }
  return encodeURI(destination).replace(/%25([\da-f]{2})/giu, '%$1').replace(/&/gu, '&amp;');
}

/** Apply one host formatting command and verify its rendered effect before editing the buffer. */
export function buildMappedPreviewFormatPatch(snapshot: MarkdownSnapshot, blockStart: number, visibleText: string,
  selection: EditorSelection, command: EditorFormattingActionId, linkDestination?: string): SourcePatch | undefined {
  const mapping = mapPreviewTextSelection(snapshot, blockStart, visibleText, selection);
  if (!mapping) return;
  const { source, bomOffset } = snapshot;
  const block = textBlockAt(snapshot.root, blockStart);
  const original = block && inlineMap(block.children, snapshot.body);
  if (!block || !original) return;

  const format = command.slice('format.'.length) as InlineFormat;
  const current = formatsAt(original.parts, format, selection).findLast(part =>
    part.visible.start === selection.start && part.visible.end === selection.end);
  const span = mapping.inline ?? (format === 'inline-code' && current ? {
    start: current.source.start + bomOffset, end: current.source.end + bomOffset, direction: selection.direction,
  } : undefined);
  if (!span) return;
  const { start, end } = span;
  const selectedText = visibleText.slice(selection.start, selection.end);
  const trimmedStart = selectedText.length - selectedText.trimStart().length;
  const trimmedEnd = selectedText.trimEnd().length;
  if (trimmedStart >= trimmedEnd) return;
  const trimmedSelection = { ...selection, start: selection.start + trimmedStart, end: selection.start + trimmedEnd };

  let patch: SourcePatch | null;
  let destination: string | undefined;
  if (format === 'link' || format === 'inline-code' && !current) {
    const trimmed = trimmedStart === 0 && trimmedEnd === selectedText.length ? span :
      mapPreviewTextSelection(snapshot, blockStart, visibleText, trimmedSelection)?.inline;
    if (!trimmed) return;
    const { start, end } = trimmed;
    const raw = source.slice(start, end);
    if (format === 'inline-code') {
      const literal = selectedText.slice(trimmedStart, trimmedEnd);
      const code = buildSourceCommandPatch(command, literal, { start: 0, end: literal.length, direction: span.direction });
      if (!code) return;
      patch = { start, end, expected: raw, insert: code.insert };
    } else {
      destination = markdownLinkDestination(linkDestination);
      if (!destination) return;
      const label = raw.replace(/(?<!\\)[[\]]/gu, '\\$&');
      patch = { start, end, expected: raw, insert: `[${label}](<${destination}>)` };
    }
  } else if (current && current.kind === 'styled') {
    const first = current.children?.[0];
    const last = current.children?.at(-1);
    if (!first || !last) return;
    patch = { start: current.source.start + bomOffset, end: current.source.end + bomOffset,
      expected: snapshot.body.slice(current.source.start, current.source.end),
      insert: snapshot.body.slice(first.source.start, last.source.end) };
  } else if (current && format === 'inline-code') {
    const escaped = escapeReaderPlainText(selectedText).replace(/[$=]/gu, '\\$&');
    patch = { start, end, expected: source.slice(start, end), insert: encodePreviewEdgeWhitespace(escaped) };
  } else {
    patch = buildSourceCommandPatch(command, source, span);
  }
  if (!patch || patch.start === patch.end || patch.insert === patch.expected) return;

  const candidate = parseMarkdownSnapshot(source.slice(0, patch.start) + patch.insert + source.slice(patch.end));
  const nextBlock = textBlockAt(candidate.root, blockStart);
  const next = nextBlock && inlineMap(nextBlock.children, candidate.body);
  if (nextBlock?.type !== block.type || !next || !sameMarkdownOutsideBlock(snapshot, candidate, blockStart)) return;
  const expected = inlineStructure(original.parts, snapshot.body, current);
  if (current) {
    if (next.text !== visibleText || inlineStructure(next.parts, candidate.body) !== expected) return;
    return patch;
  }

  const formattedSelection = trimmedSelection;
  const existingCount = formatsAt(original.parts, format, formattedSelection).length;
  const candidateFormats = formatsAt(next.parts, format, formattedSelection);
  if (candidateFormats.length <= existingCount) return;
  const oldSyntax = inlineStructure(original.parts, snapshot.body);
  const added = candidateFormats.some(part => part.visible.start === formattedSelection.start && part.visible.end === formattedSelection.end &&
    (format !== 'link' || part.destination === destination?.replace(/&amp;/gu, '&')) &&
    inlineStructure(next.parts, candidate.body, part) === oldSyntax);
  if (next.text !== visibleText || !added) return;
  return patch;
}

/** Replace preview text as a literal, verifying the adjacent Markdown still parses the same way. */
export function buildPreviewReplacementPatch(snapshot: MarkdownSnapshot, blockStart: number, visibleText: string,
  selection: EditorSelection, insert: string): SourcePatch | undefined {
  if (/[\r\n\u0000\uD800-\uDFFF]/u.test(insert)) return;
  const mapping = mapPreviewTextSelection(snapshot, blockStart, visibleText, selection);
  if (!mapping?.replace) return;
  const { start, end } = mapping.replace;
  const { source, bomOffset } = snapshot;
  const original = textBlockAt(snapshot.root, blockStart);
  const mapped = original && inlineMap(original.children, snapshot.body);
  if (!original || !mapped) return;
  const nextText = visibleText.slice(0, selection.start) + insert + visibleText.slice(selection.end);
  const removedStyle = insert === '' ? replaceRange(mapped.parts, selection.start, selection.end)?.wholeStyle : undefined;
  if (removedStyle && protectedSources([removedStyle], snapshot.body).length) return;
  const expectedSyntax = inlineStructure(mapped.parts, snapshot.body, undefined, removedStyle);
  const rangeStart = removedStyle ? removedStyle.source.start + bomOffset : start;
  const rangeEnd = removedStyle ? removedStyle.source.end + bomOffset : end;
  const literal = escapeReaderPlainText(insert).replace(/[$=]/gu, '\\$&');
  const candidates = [...new Set([literal, encodePreviewEdgeWhitespace(literal)])]
    .map(encoded => ({ encoded, start: rangeStart, end: rangeEnd, caret: rangeStart + encoded.length }));
  // Cutting text at the start or in a styled run may expose whitespace that
  // the parser would trim or treat as a new delimiter boundary.
  const leading = insert === '' ? /^[ \t]+/u.exec(visibleText.slice(selection.end))?.[0] : undefined;
  if (leading && source.slice(rangeEnd, rangeEnd + leading.length) === leading) {
    candidates.push({ encoded: encodePreviewEdgeWhitespace(leading), start: rangeStart,
      end: rangeEnd + leading.length, caret: rangeStart });
  }
  const trailing = insert === '' ? /[ \t]+$/u.exec(visibleText.slice(0, selection.start))?.[0] : undefined;
  if (trailing && source.slice(rangeStart - trailing.length, rangeStart) === trailing) {
    const encoded = encodePreviewEdgeWhitespace(trailing);
    const start = rangeStart - trailing.length;
    candidates.push({ encoded, start, end: rangeEnd, caret: start + encoded.length });
  }
  for (const { encoded, start: replaceStart, end: replaceEnd, caret } of candidates) {
    const candidate = parseMarkdownSnapshot(source.slice(0, replaceStart) + encoded + source.slice(replaceEnd));
    const edited = textBlockAt(candidate.root, blockStart);
    const next = edited && inlineMap(edited.children, candidate.body);
    const patch: SourcePatch = { start: replaceStart, end: replaceEnd, expected: source.slice(replaceStart, replaceEnd), insert: encoded,
      selection: { start: caret, end: caret, direction: 'none' } };
    if (edited?.type === original.type && next && next.text === nextText &&
        inlineStructure(next.parts, candidate.body) === expectedSyntax && sameMarkdownOutsideBlock(snapshot, candidate, blockStart)) {
      return patch;
    }
    if (nextText === '' && mapping.topLevel && original.type === 'paragraph') {
      const remaining = snapshot.root.children.filter(node => node !== original);
      const signature = (node: Nodes) => JSON.stringify(node, (key, value) => key === 'position' ? undefined : value);
      if (remaining.length === candidate.root.children.length &&
          remaining.every((node, index) => signature(node) === signature(candidate.root.children[index]))) {
        return patch;
      }
    }
  }
}

export interface PreviewRangePoint {
  readonly blockStart: number;
  readonly offset: number;
  readonly text?: string;
}

export interface PreviewRangePatch extends SourcePatch {
  readonly caret?: PreviewRangePoint;
}

type InlineMap = NonNullable<ReturnType<typeof inlineMap>>;
type Edge = 'before' | 'after';
type StyledFragment = {
  readonly kind: 'styled';
  readonly part: InlinePart;
  readonly children: readonly Fragment[];
  readonly delimiter?: string;
};
type Fragment =
  | { readonly kind: 'source'; readonly part: InlinePart }
  | { readonly kind: 'text'; readonly source: Span; readonly length: number; readonly edge: Edge }
  | StyledFragment
  | { readonly kind: 'input'; readonly text: string };

function isGraphemeBoundary(text: string, offset: number): boolean {
  return Number.isSafeInteger(offset) && offset >= 0 && (offset === text.length ||
    graphemes.segment(text).containing(offset)?.index === offset);
}

function pointMap(snapshot: MarkdownSnapshot, point: PreviewRangePoint) {
  const match = findPreviewTextBlock(snapshot, point.blockStart);
  const mapped = match && inlineMap(match.node.children, snapshot.body);
  if (!match || !mapped || point.text !== undefined && point.text !== mapped.text ||
    !isGraphemeBoundary(mapped.text, point.offset)) return;
  return { ...match, ...mapped };
}

function touchesProtected(parts: readonly InlinePart[], start: number, end: number): boolean {
  return parts.some(part => {
    const span = part.visible;
    if (span.start >= end || span.end <= start) return false;
    return part.kind === 'protected' || touchesProtected(part.children ?? [], start, end);
  });
}

function protectedSources(parts: readonly InlinePart[], body: string): string[] {
  return parts.flatMap(part => part.kind === 'protected' ? [body.slice(part.source.start, part.source.end)] :
    protectedSources(part.children ?? [], body));
}

function contiguousParts(parts: readonly InlinePart[]): boolean {
  return parts.every((part, index) => (index === 0 || parts[index - 1].source.end === part.source.start) &&
    (part.kind !== 'styled' || contiguousParts(part.children ?? [])));
}

function keepInline(parts: readonly InlinePart[], offset: number, edge: Edge): Fragment[] | undefined {
  const kept: Fragment[] = [];
  for (const part of parts) {
    const { start, end } = part.visible;
    if (part.kind === 'text' && (edge === 'before' ? end === offset : start === offset)) {
      kept.push({ kind: 'text', source: part.source, length: end - start, edge });
    } else if (edge === 'before' ? end <= offset : start >= offset) kept.push({ kind: 'source', part });
    else if (start < offset && end > offset) {
      if (part.kind === 'styled') {
        const children = keepInline(part.children ?? [], offset, edge);
        if (!children) return;
        kept.push({ kind: 'styled', part, children });
      } else if (part.kind === 'text') {
        const boundary = textBoundary(part, offset);
        if (boundary === undefined) return;
        const source = edge === 'before' ? { start: part.source.start, end: boundary } :
          { start: boundary, end: part.source.end };
        kept.push({ kind: 'text', source, length: edge === 'before' ? offset - start : end - offset, edge });
      } else return;
    }
  }
  return kept;
}

function rangeFragments(parts: readonly InlinePart[], start: number, end: number, input: string): Fragment[] | undefined {
  const containingStyle = parts.find(part => part.kind === 'styled' &&
    part.visible.start <= start && part.visible.end >= end);
  // Inherit the style only when it encloses the entire selection. On a full
  // deletion, discard the empty style and its Markdown delimiters.
  if (containingStyle && (input !== '' || containingStyle.visible.start !== start || containingStyle.visible.end !== end)) {
    const children = rangeFragments(containingStyle.children ?? [], start, end, input);
    if (!children) return;
    return parts.flatMap<Fragment>(part => part === containingStyle ? [{ kind: 'styled', part, children }] :
      [{ kind: 'source', part }]);
  }
  const before = keepInline(parts, start, 'before');
  const after = keepInline(parts, end, 'after');
  return before && after && [...before, { kind: 'input', text: input }, ...after];
}

const entity = (character: string) => '&#' + character.codePointAt(0) + ';';

type RangeEncoding = 'literal' | 'spaces' | 'breakEntities' | 'inputEntities' | 'edgeEntities';

function literalRangeInput(text: string, mode: RangeEncoding, lineEnding: string): string {
  const entities = mode === 'inputEntities' || mode === 'edgeEntities';
  return text.split('\n').map(line => {
    const literal = entities ? line.replace(/[!-/:-@[-`{-~]/gu, entity)
      .replace(/^[\p{L}\p{N}]|[\p{L}\p{N}]$/gu, entity) :
      escapeReaderPlainText(line).replace(/[$=]/gu, '\\$&');
    return mode === 'literal' ? literal : encodePreviewEdgeWhitespace(literal);
  }).join(entities || mode === 'breakEntities' ? '&#10;' : lineEnding);
}

function renderRange(fragments: readonly Fragment[], body: string, mode: RangeEncoding, lineEnding = '\n') {
  let raw = '';
  let caret: number | undefined;
  let offset = 0;
  const styles: unknown[] = [];
  const protectedNodes: string[] = [];
  const write = (items: readonly Fragment[], signatures: unknown[]) => {
    for (const fragment of items) {
      if (fragment.kind === 'input') {
        raw += literalRangeInput(fragment.text, mode, lineEnding);
        caret = raw.length;
        offset += fragment.text.length;
      } else if (fragment.kind === 'text') {
        let kept = body.slice(fragment.source.start, fragment.source.end);
        if (mode !== 'literal') kept = encodePreviewEdgeWhitespace(kept);
        if (mode === 'edgeEntities') kept = fragment.edge === 'before' ? kept.replace(/[\p{L}\p{N}]$/u, entity) :
          kept.replace(/^[\p{L}\p{N}]/u, entity);
        raw += kept;
        offset += fragment.length;
      } else {
        const { part } = fragment;
        const start = offset;
        const original = body.slice(part.source.start, part.source.end);
        if (part.kind === 'styled') {
          const children = part.children ?? [];
          const first = children[0];
          const last = children.at(-1);
          const nested: unknown[] = [];
          if (first && last) {
            const delimiter = fragment.kind === 'styled' ? fragment.delimiter : undefined;
            raw += delimiter ?? body.slice(part.source.start, first.source.start);
            write(fragment.kind === 'styled' ? fragment.children : children.map(child => ({ kind: 'source', part: child })), nested);
            raw += delimiter ?? body.slice(last.source.end, part.source.end);
          } else raw += original;
          signatures.push([part.format, start, offset, nested]);
        } else {
          raw += original;
          offset += part.visible.end - part.visible.start;
          if (part.kind === 'protected') {
            signatures.push(['protected', start, offset, original]);
            protectedNodes.push(original);
          }
        }
      }
    }
  };
  write(fragments, styles);
  return { raw, caret, styles: JSON.stringify(styles), protectedNodes };
}

function alternateDelimiters(parts: readonly Fragment[], body: string, direction: 'left' | 'right' | 'both'): Fragment[] {
  const index = parts.findIndex(part => part.kind === 'input');
  return parts.map((fragment, position) => {
    if (index < 0 && fragment.kind === 'styled') {
      return { ...fragment, children: alternateDelimiters(fragment.children, body, direction) };
    }
    if (index < 0 || !(position === index - 1 && direction !== 'right' || position === index + 1 && direction !== 'left') ||
      fragment.kind !== 'source' && fragment.kind !== 'styled') return fragment;
    const { part } = fragment;
    if (part.kind !== 'styled' || part.format !== 'bold' && part.format !== 'italic') return fragment;
    const children = part.children ?? [];
    const first = children[0];
    const last = children.at(-1);
    if (!first || !last) return fragment;
    const opener = body.slice(part.source.start, first.source.start);
    const width = part.format === 'bold' ? 2 : 1;
    if (opener.length !== width || opener !== body.slice(last.source.end, part.source.end) || !/^(?:\*+|_+)$/u.test(opener)) {
      return fragment;
    }
    const delimiter = (opener.startsWith('*') ? '_' : '*').repeat(width);
    return { kind: 'styled', part, delimiter,
      children: fragment.kind === 'styled' ? fragment.children : children.map(child => ({ kind: 'source', part: child })) };
  });
}

function mergeIdenticalStyles(parts: readonly Fragment[]): Fragment[] {
  const nested = parts.map(part => part.kind === 'styled' ? { ...part, children: mergeIdenticalStyles(part.children) } : part);
  const index = nested.findIndex(part => part.kind === 'input' && part.text === '');
  const before = nested[index - 1];
  const after = nested[index + 1];
  if (index < 1 || !before || !after || before.kind !== 'source' && before.kind !== 'styled' ||
    after.kind !== 'source' && after.kind !== 'styled' || before.part.kind !== 'styled' ||
    after.part.kind !== 'styled' || before.part.format !== after.part.format) return nested;
  const childrenOf = (fragment: typeof before | typeof after): readonly Fragment[] => fragment.kind === 'styled' ?
    fragment.children : fragment.part.children?.map(part => ({ kind: 'source', part })) ?? [];
  return [...nested.slice(0, index - 1), { kind: 'styled', part: before.part,
    children: [...childrenOf(before), nested[index], ...childrenOf(after)] }, ...nested.slice(index + 2)];
}

function withoutPositions(node: Nodes): string {
  return JSON.stringify(node, (key, value) => key === 'position' ? undefined : value);
}

function inlineContentSpan(map: InlineMap, block: TextBlock): Span | undefined {
  const span = sourceSpan(block);
  if (!span) return;
  return {
    start: map.parts[0]?.source.start ?? span.start,
    end: map.parts.at(-1)?.source.end ?? span.end,
  };
}

function trimSharedSource(from: number, expected: string, insert: string, caret: number): SourcePatch {
  let left = 0;
  let right = 0;
  const shared = Math.min(expected.length, insert.length);
  while (left < shared && expected[left] === insert[left]) left += 1;
  // Keep each CRLF and surrogate pair together in the source transaction.
  const splitToken = (raw: string, offset: number) =>
    /[\uD800-\uDBFF]/u.test(raw[offset - 1] ?? '') && /[\uDC00-\uDFFF]/u.test(raw[offset] ?? '') ||
    raw[offset - 1] === '\r' && raw[offset] === '\n';
  if (splitToken(expected, left) || splitToken(insert, left)) left -= 1;
  while (right < shared - left && expected.at(-right - 1) === insert.at(-right - 1)) right += 1;
  if (splitToken(expected, expected.length - right) || splitToken(insert, insert.length - right)) right -= 1;
  return { start: from + left, end: from + expected.length - right, expected: expected.slice(left, expected.length - right),
    insert: insert.slice(left, insert.length - right), selection: { start: caret, end: caret, direction: 'none' } };
}

/** Replace one visible range, keeping the unselected inline text and every unaffected block. */
export function buildPreviewRangePatch(source: string, selection: {
  readonly start: PreviewRangePoint;
  readonly end: PreviewRangePoint;
}, value: string): PreviewRangePatch | undefined {
  if (/[\u0000\uD800-\uDFFF]/u.test(value)) return;
  value = value.replace(/\r\n?/gu, '\n');
  const { start, end } = selection;
  const snapshot = parseMarkdownSnapshot(source);
  const first = pointMap(snapshot, start);
  const sameBlock = start.blockStart === end.blockStart;
  const last = sameBlock ? first : pointMap(snapshot, end);
  if (!first || !last || start.blockStart > end.blockStart ||
    value.includes('\n') && first.node.type !== 'paragraph' ||
    sameBlock && (end.offset <= start.offset || end.text !== undefined && end.text !== first.text ||
      !isGraphemeBoundary(first.text, end.offset))) return;
  const head = inlineContentSpan(first, first.node);
  const tail = inlineContentSpan(last, last.node);
  if (!head || !tail || !contiguousParts(first.parts) || !contiguousParts(last.parts)) return;

  let fragments: Fragment[] | undefined;
  const firstIndex = snapshot.root.children.indexOf(first.top);
  const lastIndex = snapshot.root.children.indexOf(last.top);
  let suffix = '';
  if (sameBlock) {
    if (touchesProtected(first.parts, start.offset, end.offset)) return;
    fragments = rangeFragments(first.parts, start.offset, end.offset, value);
  } else {
    if (first.node !== first.top || last.node !== last.top || firstIndex < 0 || firstIndex >= lastIndex ||
      last.node.type !== 'paragraph' || first.node.type !== 'paragraph' &&
      (first.node.type !== 'heading' || !/^ {0,3}#{1,6}[ \t]/u.test(snapshot.body.slice(start.blockStart, head.start)))) return;
    if (touchesProtected(first.parts, start.offset, Infinity) || touchesProtected(last.parts, -Infinity, end.offset)) return;
    for (let index = firstIndex + 1; index < lastIndex; index += 1) {
      const block = snapshot.root.children[index];
      const mapped = block.type === 'paragraph' && inlineMap(block.children, snapshot.body);
      if (!mapped || touchesProtected(mapped.parts, -Infinity, Infinity)) return;
    }
    const before = keepInline(first.parts, start.offset, 'before');
    const after = keepInline(last.parts, end.offset, 'after');
    if (before && after) fragments = [...before, { kind: 'input', text: value }, ...after];
    suffix = snapshot.body.slice(head.end, first.node.position?.end.offset);
  }
  if (!fragments) return;

  const expectedText = first.text.slice(0, start.offset) + value + last.text.slice(end.offset);
  const from = head.start + snapshot.bomOffset;
  const to = tail.end + snapshot.bomOffset;
  const expected = source.slice(from, to);
  const originalProtected = JSON.stringify(protectedSources(sameBlock ? first.parts : [...first.parts, ...last.parts], snapshot.body));
  const checked = new Set<string>();
  const lineEnding = snapshot.body.match(/\r\n|\n|\r/u)?.[0] ?? '\n';
  const alternatives = function* () {
    yield fragments;
    if (value === '') yield mergeIdenticalStyles(fragments);
    for (const direction of ['right', 'left', 'both'] as const) {
      yield alternateDelimiters(fragments, snapshot.body, direction);
    }
  };
  const encodings: readonly RangeEncoding[] = value.includes('\n')
    ? ['literal', 'spaces', 'breakEntities', 'inputEntities', 'edgeEntities']
    : ['literal', 'spaces', 'inputEntities', 'edgeEntities'];
  for (const parts of alternatives()) for (const mode of encodings) {
    const output = renderRange(parts, snapshot.body, mode, lineEnding);
    if (output.caret === undefined || JSON.stringify(output.protectedNodes) !== originalProtected) continue;
    const insert = output.raw + suffix;
    if (insert === expected || checked.has(insert)) continue;
    checked.add(insert);
    const next = parseMarkdownSnapshot(source.slice(0, from) + insert + source.slice(to));
    const edited = textBlockAt(next.root, start.blockStart);
    const mapped = edited && inlineMap(edited.children, next.body);
    const keepBlock = Boolean(edited?.type === first.node.type && mapped && mapped.text === expectedText &&
      renderRange(mapped.parts.map(part => ({ kind: 'source', part })), next.body, 'literal').styles === output.styles);
    const removeBlock = !keepBlock && first.node === first.top && first.node.type === 'paragraph' && insert === '';
    if (!keepBlock && !removeBlock) continue;
    if (sameBlock && keepBlock) {
      if (!sameMarkdownOutsideBlock(snapshot, next, start.blockStart)) continue;
    } else {
      const before = snapshot.root.children.slice(0, firstIndex);
      const after = snapshot.root.children.slice(lastIndex + 1);
      const untouched = [...before, ...after];
      if (keepBlock && next.root.children[before.length] !== edited ||
        untouched.length + Number(keepBlock) !== next.root.children.length ||
        untouched.some((node, index) => withoutPositions(node) !==
          withoutPositions(next.root.children[index + Number(keepBlock && index >= before.length)]))) continue;
    }
    const caret = from + output.caret;
    return { ...trimSharedSource(from, expected, insert, caret),
      caret: keepBlock ? { blockStart: start.blockStart, offset: start.offset + value.length } : undefined };
  }
}
