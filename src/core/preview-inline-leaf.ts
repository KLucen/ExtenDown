import type { Heading, Nodes, Paragraph, PhrasingContent, TableCell } from 'mdast';
import { parseMarkdownSnapshot, type MarkdownSnapshot } from './markdown-snapshot.ts';
import type { PreviewSourcePatch } from './preview-edit.ts';
import { encodePreviewEdgeWhitespace, replacePreviewInlineLines } from './preview-inline-text.ts';
import { escapeReaderPlainText } from './reader-edit.ts';

type InlineBlock = Heading | Paragraph | TableCell;
type InlinePart = string | { type: string; source: string } | { type: string; children: InlinePart[] };

export interface EditablePreviewLeaf {
  readonly blockStart: number;
  readonly offset: number;
  readonly end: number;
  readonly text: string;
  readonly path: readonly number[];
}

function inlineStyle(node: PhrasingContent) {
  return node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete' ? node : undefined;
}

function protectedInline(node: PhrasingContent): boolean {
  return node.type === 'link' || node.type === 'linkReference' || node.type === 'inlineCode' ||
    node.type === 'inlineMath' || node.type === 'image' || node.type === 'imageReference' ||
    node.type === 'break' || node.type === 'footnoteReference';
}

/** Text leaves next to protected markup are edited independently of the block. */
export function previewInlineLeaves(block: InlineBlock): EditablePreviewLeaf[] {
  const start = block.position?.start.offset;
  if (start === undefined) return [];
  const blockStart = start;
  let protectedContent = false;
  const leaves: EditablePreviewLeaf[] = [];
  function visit(children: readonly PhrasingContent[], path: readonly number[]): boolean {
    return children.every((node, index) => {
      const next = [...path, index];
      const style = inlineStyle(node);
      if (style) return visit(style.children, next);
      const offset = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (offset === undefined || end === undefined) return false;
      if (node.type === 'text') {
        leaves.push({ blockStart, offset, end, text: node.value, path: next });
        return true;
      }
      if (!protectedInline(node)) return false;
      protectedContent = true;
      return true;
    });
  }
  return visit(block.children, []) && protectedContent ? leaves : [];
}

function blockAt(node: Nodes, offset: number, kind?: InlineBlock['type']): InlineBlock | undefined {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  if (from === undefined || to === undefined || offset < from || offset >= to) return;
  if (from === offset && (node.type === 'heading' || node.type === 'paragraph' || node.type === 'tableCell') &&
    (!kind || node.type === kind)) return node;
  if ('children' in node) {
    for (const child of node.children) {
      const block = blockAt(child, offset, kind);
      if (block) return block;
    }
  }
}

function shape(nodes: readonly PhrasingContent[], source: string): InlinePart[] {
  return nodes.map(node => {
    if (node.type === 'text') return node.value;
    const style = inlineStyle(node);
    return style ? { type: style.type, children: shape(style.children, source) } : {
      type: node.type, source: source.slice(node.position?.start.offset, node.position?.end.offset),
    };
  });
}

export function buildPreviewLeafPatch(snapshot: MarkdownSnapshot, target: EditablePreviewLeaf, text: string, math: boolean):
  { patch: PreviewSourcePatch; leaf: EditablePreviewLeaf } | null {
  if (/[\u0000\uD800-\uDFFF]/u.test(text)) return null;
  const block = blockAt(snapshot.root, target.blockStart);
  if (!block) return null;
  const current = previewInlineLeaves(block).find(leaf => leaf.offset === target.offset && leaf.end === target.end);
  if (target.text !== '' && (!current || current.text !== target.text)) return null;
  if (target.text === '' && (target.offset !== target.end || target.offset < target.blockStart ||
    target.offset > (block.position?.end.offset ?? -1))) return null;

  const expected = shape(block.children, snapshot.body);
  const path = current?.path ?? target.path;
  let parts = expected;
  for (const index of path.slice(0, -1)) {
    const part = parts[index];
    if (typeof part !== 'object' || !('children' in part)) return null;
    parts = part.children;
  }
  const index = path.at(-1);
  if (index === undefined || index > parts.length) return null;
  parts.splice(index, target.text === '' ? 0 : 1, ...(text === '' ? [] : [text]));

  const from = target.offset + snapshot.bomOffset;
  const to = target.end + snapshot.bomOffset;
  const raw = snapshot.source.slice(from, to);
  const escape = (value: string) => {
    const plain = escapeReaderPlainText(value);
    const escaped = snapshot.source[to] === '[' ? plain.replace(/!$/u, '\\!') : plain;
    return math ? escaped.replace(/\$/gu, '\\$') : escaped;
  };
  const literal = replacePreviewInlineLines(raw, target.text, text, escape);
  // Entity-encode edge whitespace when Markdown would trim it or treat it as
  // a hard break. The live DOM still reflects exactly what the user typed.
  const padded = replacePreviewInlineLines(raw, target.text, text, value => encodePreviewEdgeWhitespace(escape(value)));
  if (literal === null || padded === null) return null;
  for (const insert of new Set([literal, padded])) {
    const next = parseMarkdownSnapshot(snapshot.source.slice(0, from) + insert + snapshot.source.slice(to), { math });
    const parsed = blockAt(next.root, target.blockStart, block.type);
    if (!parsed || JSON.stringify(shape(parsed.children, next.body)) !== JSON.stringify(expected)) continue;
    const end = target.offset + insert.length;
    const nextLeaf = text === '' ? { ...target, end, text } :
      previewInlineLeaves(parsed).find(leaf => leaf.offset === target.offset && leaf.end === end);
    if (nextLeaf) return { patch: { from, to, expected: raw, insert }, leaf: nextLeaf };
  }
  return null;
}
