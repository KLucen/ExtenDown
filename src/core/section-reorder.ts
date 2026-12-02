import type { Nodes, Root } from 'mdast';
import type { SourcePatch } from './editor-commands.ts';
import { parseMarkdownSnapshot } from './markdown-snapshot.ts';
import { sectionsFromSnapshot } from './sections.ts';

export type SectionDropPlacement = 'before' | 'after';

function lineStart(source: string, offset: number, bomOffset: number): number {
  if (offset === source.length) return offset;
  return Math.max(bomOffset, 1 + Math.max(source.lastIndexOf('\n', offset - 1), source.lastIndexOf('\r', offset - 1)));
}

function splitTrailingLines(text: string) {
  let boundary = text.length;
  let cursor = boundary;
  while (cursor > 0) {
    const character = text[cursor - 1];
    if (character === ' ' || character === '\t') {
      cursor -= 1;
      continue;
    }
    if (character !== '\n' && character !== '\r') break;
    cursor -= character === '\n' && text[cursor - 2] === '\r' ? 2 : 1;
    boundary = cursor;
  }
  return { content: text.slice(0, boundary), separator: text.slice(boundary) };
}

function markdownContent(node: Nodes | Nodes[]): string {
  return JSON.stringify(node, (key, value) => key === 'position' ? undefined : value);
}

// CommonMark references use the first definition of a label in the document.
function firstDefinitions(root: Root): ReadonlyMap<string, string> {
  const definitions = new Map<string, string>();
  function visit(node: Nodes) {
    if (node.type === 'definition' || node.type === 'footnoteDefinition') {
      const key = `${node.type}:${node.identifier.toUpperCase()}`;
      if (!definitions.has(key)) {
        definitions.set(key, node.type === 'definition' ? JSON.stringify([node.url, node.title]) : markdownContent(node.children));
      }
    }
    if ('children' in node) node.children.forEach(visit);
  }
  visit(root);
  return definitions;
}

/** Move a complete section among siblings in one undoable source edit. */
export function buildSectionReorderPatch(
  source: string,
  fromIndex: number,
  targetIndex: number,
  placement: SectionDropPlacement = fromIndex < targetIndex ? 'after' : 'before',
): SourcePatch | undefined {
  const original = parseMarkdownSnapshot(source);
  const { sections } = sectionsFromSnapshot(original);
  const from = sections[fromIndex];
  const target = sections[targetIndex];
  if (!from || !target || from === target || from.parentIndex !== target.parentIndex) return;

  const fromStart = lineStart(source, from.subtreeRange.start, original.bomOffset);
  const fromEnd = lineStart(source, from.subtreeRange.end, original.bomOffset);
  const dropOffset = lineStart(source, placement === 'before' ? target.subtreeRange.start : target.subtreeRange.end, original.bomOffset);
  if (dropOffset >= fromStart && dropOffset <= fromEnd) return;

  const start = Math.min(fromStart, dropOffset);
  const split = dropOffset < fromStart ? fromStart : fromEnd;
  const end = Math.max(fromEnd, dropOffset);
  const first = splitTrailingLines(source.slice(start, split));
  const second = splitTrailingLines(source.slice(split, end));
  // Keep blank lines at the boundaries, including the document's final line ending.
  const insert = second.content + first.separator + first.content + second.separator;
  const expected = source.slice(start, end);
  if (insert === expected) return;

  function movedOffset(offset: number): number {
    if (offset < start || offset >= end) return offset;
    return offset < split ? offset + second.content.length + first.separator.length : offset - (split - start);
  }

  const candidate = parseMarkdownSnapshot(source.slice(0, start) + insert + source.slice(end));
  const result = sectionsFromSnapshot(candidate).sections;
  const headingByOffset = new Map(sections.map(section => [movedOffset(section.headingRange.start), section]));
  if (result.length !== sections.length || !result.every(section => {
    const previous = headingByOffset.get(section.headingRange.start);
    if (!previous) return false;
    const expectedParent = previous.parentIndex === null ? null : movedOffset(sections[previous.parentIndex].headingRange.start);
    return expectedParent === (section.parentIndex === null ? null : result[section.parentIndex].headingRange.start);
  })) return;

  const originalBlocks = new Map(original.root.children.map(node => [
    movedOffset(node.position!.start.offset! + original.bomOffset), node,
  ]));
  if (candidate.root.children.length !== originalBlocks.size || !candidate.root.children.every(node => {
    const previous = originalBlocks.get(node.position!.start.offset! + candidate.bomOffset);
    return previous && markdownContent(previous) === markdownContent(node);
  })) return;

  const originalDefinitions = firstDefinitions(original.root);
  const nextDefinitions = firstDefinitions(candidate.root);
  if (originalDefinitions.size !== nextDefinitions.size ||
      [...originalDefinitions].some(([label, content]) => nextDefinitions.get(label) !== content)) return;

  const cursor = movedOffset(from.headingRange.start);
  return { start, end, expected, insert, selection: { start: cursor, end: cursor, direction: 'none' } };
}
