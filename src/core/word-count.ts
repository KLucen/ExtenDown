import type { Root } from 'mdast';

interface MarkdownNode {
  readonly type: string;
  readonly value?: string;
  readonly alt?: string | null;
  readonly children?: readonly MarkdownNode[];
}

const WORD = /\p{Script=Han}|[\p{L}\p{N}]+(?:[.,][\p{L}\p{N}]+)*(?:['’][\p{L}\p{N}]+)*/gu;

/** Count visible Markdown text, one CJK character or English/number token at a time. */
export function countMarkdownWords(root: Root): number {
  const parts: string[] = [];
  function collect(node: MarkdownNode) {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') {
      if (node.value) parts.push(node.value);
      return;
    }
    if (node.type === 'image') {
      if (node.alt) parts.push(node.alt);
      return;
    }
    if (node.type === 'math' || node.type === 'inlineMath' || node.type === 'html' ||
        node.type === 'yaml' || node.type === 'toml') return;
    node.children?.forEach(collect);
  }
  root.children.forEach(collect);
  return Array.from(parts.join(' ').matchAll(WORD)).length;
}
