import type { Nodes, RootContent } from 'mdast';
import { buildSourceCommandPatch, type EditorCommandId, type EditorSelection, type SourcePatch } from './editor-commands.ts';
import { editorToMarkdownText, markdownToEditorText } from './editor-text.ts';
import { parseMarkdownSnapshot, type MarkdownSnapshot } from './markdown-snapshot.ts';
import type { MappedPreviewSelection } from './preview-selection.ts';

function syntax(node: Nodes | Nodes[]): string {
  return JSON.stringify(node, (key, value) => key === 'position' ? undefined : value);
}

function commandPatch(id: EditorCommandId, snapshot: MarkdownSnapshot, selection: EditorSelection): SourcePatch | undefined {
  const { body, bomOffset } = snapshot;
  const lineEnding = /\r\n|\n|\r/u.exec(body)?.[0] ?? '\n';
  if (lineEnding === '\n' && !body.includes('\r')) {
    if (!bomOffset) return buildSourceCommandPatch(id, body, selection) ?? undefined;
    const shift = (offset: number) => offset - bomOffset;
    const patch = buildSourceCommandPatch(id, body, { ...selection, start: shift(selection.start), end: shift(selection.end) });
    return patch ? { ...patch, start: patch.start + bomOffset, end: patch.end + bomOffset, selection: patch.selection && {
      ...patch.selection, start: patch.selection.start + bomOffset, end: patch.selection.end + bomOffset,
    } } : undefined;
  }
  const source = markdownToEditorText(body);
  const offsetInEditor = (offset: number) => markdownToEditorText(body.slice(0, offset - bomOffset)).length;
  const patch = buildSourceCommandPatch(id, source, {
    start: offsetInEditor(selection.start), end: offsetInEditor(selection.end), direction: selection.direction,
  });
  if (!patch) return;
  const convert = (text: string) => editorToMarkdownText(text, lineEnding === '\r\n' ? 'crlf' : lineEnding === '\r' ? 'cr' : 'lf');
  const offsetInSource = (offset: number, text: string) => convert(text.slice(0, offset)).length + bomOffset;
  const start = offsetInSource(patch.start, source);
  const end = offsetInSource(patch.end, source);
  const expected = convert(patch.expected);
  if (snapshot.source.slice(start, end) !== expected) return;
  const candidate = source.slice(0, patch.start) + patch.insert + source.slice(patch.end);
  return { start, end, expected, insert: convert(patch.insert), selection: patch.selection && {
    start: offsetInSource(patch.selection.start, candidate), end: offsetInSource(patch.selection.end, candidate),
    direction: patch.selection.direction,
  } };
}

function isConvertedParagraph(id: EditorCommandId, original: RootContent, replacements: RootContent[]): boolean {
  const [node] = replacements;
  if (original.type !== 'paragraph' || replacements.length !== 1) return false;
  if (id === 'paragraph.heading') {
    return node.type === 'heading' && node.depth === 2 && syntax(node.children) === syntax(original.children);
  }
  if (id === 'paragraph.quote') {
    return node.type === 'blockquote' && node.children.length === 1 && syntax(node.children[0]) === syntax(original);
  }
  if (node.type !== 'list' || node.ordered || !node.children.length) return false;
  const task = id === 'paragraph.task';
  const paragraphs = node.children.map(item => item.children.length === 1 && (task ? item.checked === false : item.checked === null)
    ? item.children[0] : undefined);
  if (paragraphs.some(paragraph => paragraph?.type !== 'paragraph')) return false;
  if (paragraphs.length === 1) return syntax(paragraphs[0]!) === syntax(original);
  // The source command prefixes every line of a multiline paragraph. A list
  // can represent those lines separately, while preserving their inline data.
  const joined = paragraphs.flatMap((paragraph, index) => paragraph?.type === 'paragraph'
    ? [...(index > 0 ? [{ type: 'text' as const, value: '\n' }] : []), ...paragraph.children] : []);
  const sameInlineText = (nodes: readonly Nodes[]) => {
    const result: Nodes[] = [];
    for (const node of nodes) {
      const previous = result.at(-1);
      if (previous?.type === 'text' && node.type === 'text') result[result.length - 1] = { type: 'text', value: previous.value + node.value };
      else result.push(node);
    }
    return syntax(result).replace(/\\r\\n|\\r/gu, '\\n');
  };
  return sameInlineText(joined) === sameInlineText(original.children);
}

function hasInlineMathChange(original: Nodes, candidate: Nodes, start: number, end: number,
  delta: number, value: string): boolean {
  if (candidate.type === 'inlineMath' && candidate.position?.start.offset === start &&
      candidate.position?.end.offset === end + delta) return candidate.value === value;
  if (original.type !== candidate.type || !('children' in original) || !('children' in candidate)) return false;
  const before = original.children;
  const after = candidate.children;
  const index = before.findIndex(node => (node.position?.start.offset ?? Infinity) <= start &&
    (node.position?.end.offset ?? -1) >= end);
  if (index < 0) return false;
  const unchangedAfter = before.length - index - 1;
  if (syntax(before.slice(0, index)) !== syntax(after.slice(0, index)) ||
      (unchangedAfter > 0 && syntax(before.slice(-unchangedAfter)) !== syntax(after.slice(-unchangedAfter)))) return false;
  const old = before[index];
  const replacement = after.slice(index, after.length - unchangedAfter);
  if (old.type !== 'text' || replacement.length < 1) {
    return replacement.length === 1 && hasInlineMathChange(old, replacement[0], start, end, delta, value);
  }
  const math = replacement.find(node => node.type === 'inlineMath' && node.position?.start.offset === start &&
    node.position?.end.offset === end + delta && node.value === value);
  return Boolean(math && replacement.filter(node => node !== math).every(node => node.type === 'text'));
}

function isFencedSelection(affected: RootContent[], before: string, expected: string, after: string): boolean {
  function remainingPart(node: RootContent | undefined, text: string) {
    return node?.type === 'paragraph' && node.children.length === 1 && node.children[0].type === 'text' &&
      markdownToEditorText(node.children[0].value) === markdownToEditorText(text.trim());
  }
  const beforeIndex = before.trim() ? 1 : 0;
  const afterLength = after.trim() ? 1 : 0;
  const code = affected[beforeIndex];
  return affected.length === beforeIndex + 1 + afterLength && code?.type === 'code' && code.lang == null &&
    markdownToEditorText(code.value) === markdownToEditorText(expected) &&
    (!beforeIndex || remainingPart(affected[0], before)) && (!afterLength || remainingPart(affected.at(-1), after));
}

/** Build source-mode commands for a verified preview selection and check the resulting block structure. */
export function buildPreviewBlockCommandPatch(snapshot: MarkdownSnapshot, id: EditorCommandId,
  mapped: MappedPreviewSelection): SourcePatch | undefined {
  const { block, inline, replace, topLevel, kind } = mapped;
  const conversion = id.startsWith('paragraph.');
  const nextBlock = id === 'insert.table' || id === 'insert.mermaid';
  const isCode = id === 'insert.code';
  const isMath = id === 'insert.math';
  if (!(conversion || nextBlock || isCode || isMath) || (conversion || isCode) && (!topLevel || kind !== 'paragraph')) return;
  const range = conversion || nextBlock ? block : replace;
  if (!range || !inline && (isCode || isMath)) return;

  const { bomOffset, source, root } = snapshot;
  const index = root.children.findIndex(node => node.position?.start.offset === block.start - bomOffset &&
    node.position?.end.offset === block.end - bomOffset);
  if (index < 0) return;
  const original = root.children[index];
  if (isCode && (range.start !== block.start || range.end !== block.end)) {
    // An interruption inside Markdown inline syntax can leave its delimiters
    // in adjacent paragraphs. Plain partial selections are safe to split.
    if (original.type !== 'paragraph' || original.children.length !== 1 || original.children[0].type !== 'text' ||
        snapshot.source.slice(block.start, block.end) !== original.children[0].value) return;
  }
  if (isMath && (/[\r\n$]/u.test(source.slice(range.start, range.end)) ||
      source[range.start - 1] === '$' || source[range.end] === '$')) return;
  const patch = commandPatch(id, snapshot, range);
  if (!patch) return;
  const candidate = parseMarkdownSnapshot(source.slice(0, patch.start) + patch.insert + source.slice(patch.end));
  const after = candidate.root.children;
  const suffixLength = root.children.length - index - 1;
  if (syntax(root.children.slice(0, index)) !== syntax(after.slice(0, index)) ||
      suffixLength > 0 && syntax(root.children.slice(-suffixLength)) !== syntax(after.slice(-suffixLength))) return;
  const affected = after.slice(index, after.length - suffixLength);
  if (conversion) return isConvertedParagraph(id, original, affected) ? patch : undefined;
  if (nextBlock) {
    const inserted = affected[1];
    return affected.length === 2 && syntax(affected[0]) === syntax(original) &&
      (id === 'insert.table' ? inserted.type === 'table' : inserted.type === 'code' && inserted.lang === 'mermaid') ? patch : undefined;
  }
  const selected = source.slice(range.start, range.end);
  if (isCode) return isFencedSelection(affected, source.slice(block.start, range.start), selected,
    source.slice(range.end, block.end)) ? patch : undefined;
  const delta = patch.insert.length - (patch.end - patch.start);
  const start = patch.start - bomOffset + selected.length - selected.trimStart().length;
  const end = range.end - bomOffset - (selected.length - selected.trimEnd().length);
  return start < end && affected.length === 1 && hasInlineMathChange(original, affected[0], start, end, delta, selected.trim()) ? patch : undefined;
}
