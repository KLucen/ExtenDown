import { decodeString } from 'micromark-util-decode-string';
import type { PhrasingContent, Root } from 'mdast';
import type { Point, Position } from 'unist';

interface DecodedText {
  readonly value: string;
  readonly offsets: readonly number[];
}

const markdownEscapeOrReference = /\\([!-/:-@[-`{-~])|&(#(?:\d{1,7}|x[\da-f]{1,6})|[\da-z]{1,31});/giu;

function decodeWithOffsets(source: string, start: number): DecodedText {
  const raw = source;
  const offsets: number[] = [];
  const value: string[] = [];
  let cursor = 0;
  const append = (text: string, sourceStart: number, advanceOffsets = false) => {
    value.push(text);
    for (let offset = 0; offset < text.length; offset += 1) offsets.push(sourceStart + (advanceOffsets ? offset : 0));
  };
  for (const match of raw.matchAll(markdownEscapeOrReference)) {
    const tokenStart = match.index!;
    append(raw.slice(cursor, tokenStart), start + cursor, true);
    append(decodeString(match[0]), start + tokenStart);
    cursor = tokenStart + match[0].length;
  }
  append(raw.slice(cursor), start + cursor, true);
  offsets.push(start + raw.length);
  return { value: value.join(''), offsets };
}

function positionAt(source: string, base: Point, offset: number): Point {
  const prefix = source.slice(base.offset ?? offset, offset);
  let line = base.line;
  let column = base.column;
  const lineBreaks = prefix.match(/\r\n|\r|\n/gu);
  if (!lineBreaks?.length) return { line, column: column + prefix.length, offset };
  line += lineBreaks.length;
  column = prefix.length - prefix.lastIndexOf('\n') ;
  if (prefix.endsWith('\r') && !prefix.endsWith('\r\n')) column = 1;
  return { line, column, offset };
}

function sourcePosition(source: string, start: Point, from: number, to: number): Position {
  return { start: positionAt(source, start, from), end: positionAt(source, start, to) };
}

function escaped(source: string, from: number): boolean {
  let backslashes = 0;
  for (let index = from - 1; index >= 0 && source[index] === '\\'; index -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function highlightedParts(source: string, node: Extract<PhrasingContent, { type: 'text' }>): PhrasingContent[] | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return null;
  const raw = source.slice(start, end);
  const decoded = decodeWithOffsets(raw, start);
  if (decoded.value !== node.value) return null;

  const markers: number[] = [];
  for (let index = 0; index < node.value.length - 1; index += 1) {
    if (node.value.slice(index, index + 2) !== '==') continue;
    const sourceOffset = decoded.offsets[index];
    if (decoded.offsets[index + 1] !== sourceOffset + 1 ||
        source.slice(sourceOffset, sourceOffset + 2) !== '==' || escaped(source, sourceOffset)) continue;
    markers.push(index);
  }
  if (markers.length < 2) return null;

  const result: PhrasingContent[] = [];
  let cursor = 0;
  let markerIndex = 0;
  while (markerIndex < markers.length - 1) {
    while (markerIndex < markers.length - 1 && markers[markerIndex] < cursor) markerIndex += 1;
    if (markerIndex >= markers.length - 1) break;
    const opening = markers[markerIndex];
    let closingIndex = markerIndex + 1;
    while (closingIndex < markers.length && markers[closingIndex] <= opening + 2) closingIndex += 1;
    while (closingIndex < markers.length &&
        (!node.value.slice(opening + 2, markers[closingIndex]).trim() ||
          /^[ \t]|[ \t]$/u.test(node.value.slice(opening + 2, markers[closingIndex])))) {
      closingIndex += 1;
    }
    if (closingIndex >= markers.length) {
      markerIndex += 1;
      continue;
    }

    const closing = markers[closingIndex];
    const sourceOpening = decoded.offsets[opening];
    const sourceContent = decoded.offsets[opening + 2];
    const sourceClosing = decoded.offsets[closing];
    const sourceEnd = decoded.offsets[closing + 2];
    if (cursor < opening) {
      const from = decoded.offsets[cursor];
      const to = decoded.offsets[opening];
      result.push({
        type: 'text', value: node.value.slice(cursor, opening),
        position: sourcePosition(source, node.position!.start, from, to),
      });
    }
    const text: PhrasingContent = {
      type: 'text',
      value: node.value.slice(opening + 2, closing),
      position: sourcePosition(source, node.position!.start, sourceContent, sourceClosing),
    };
    result.push({
      type: 'strong',
      children: [text],
      data: { hName: 'mark' },
      position: sourcePosition(source, node.position!.start, sourceOpening, sourceEnd),
    } as PhrasingContent);
    cursor = closing + 2;
    markerIndex = closingIndex + 1;
  }

  if (cursor === 0) return null;
  if (cursor < node.value.length) {
    result.push({
      type: 'text',
      value: node.value.slice(cursor),
      position: sourcePosition(source, node.position!.start, decoded.offsets[cursor], end),
    });
  }
  return result;
}

/** Interpret unescaped, non-empty ==text== runs as Markdown highlight nodes. */
export function remarkHighlightSyntax({ source }: { readonly source: string }) {
  return (tree: Root) => {
    const visit = (parent: Root | { children: PhrasingContent[] }) => {
      const children = parent.children as PhrasingContent[];
      for (let index = 0; index < children.length; index += 1) {
        const node = children[index];
        if (node.type === 'text') {
          const replacement = highlightedParts(source, node);
          if (replacement) {
            children.splice(index, 1, ...replacement);
            index += replacement.length - 1;
          }
        } else if ('children' in node && Array.isArray(node.children)) {
          visit(node as Root | { children: PhrasingContent[] });
        }
      }
    };
    visit(tree as Root);
  };
}
