import type { PhrasingContent } from 'mdast';
import type { MarkdownSnapshot } from './markdown-snapshot.ts';
import type { PreviewSourcePatch } from './preview-edit.ts';
import { escapeReaderPlainText } from './reader-edit.ts';

export type PreviewInlineText = readonly (string | {
  readonly type: 'strong' | 'emphasis' | 'delete';
  readonly children: PreviewInlineText;
})[];

export function matchesPreviewInline(nodes: readonly PhrasingContent[], text: PreviewInlineText): boolean {
  return nodes.length === text.length && nodes.every((node, index) => {
    const part = text[index];
    if (node.type === 'text') return part === node.value;
    return (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete') &&
      typeof part !== 'string' && node.type === part.type && matchesPreviewInline(node.children, part.children);
  });
}

export function encodePreviewEdgeWhitespace(text: string): string {
  return text.replace(/^[ \t]+|[ \t]+$/gu, spaces =>
    spaces.replace(/ /gu, '&#32;').replace(/\t/gu, '&#9;'));
}

export function replacePreviewInlineLines(raw: string, previous: string, next: string, escape: (text: string) => string) {
  if (previous === next) return raw;
  if (!/[\r\n]/u.test(next)) return escape(next);
  const lineBreak = /(\r\n|\r|\n)/u;
  const sourceParts = raw.split(lineBreak);
  const previousParts = previous.split(lineBreak);
  const nextParts = next.split(lineBreak);
  if (sourceParts.length !== previousParts.length || previousParts.length !== nextParts.length) return null;
  for (const [index, previousPart] of previousParts.entries()) {
    const sourcePart = sourceParts[index];
    const nextPart = nextParts[index];
    if (index % 2 === 1) {
      if (previousPart !== nextPart) return null;
    } else if (nextPart !== previousPart) {
      // Continuations can have source prefixes that are absent from visible text.
      let prefix = '';
      if (index > 0) {
        const leading = /^[ \t]*(?:>[ \t]*)*/u.exec(sourcePart)?.[0] ?? '';
        const length = sourcePart.length - previousPart.length;
        prefix = length >= 0 && length <= leading.length && sourcePart.endsWith(previousPart)
          ? leading.slice(0, length) : leading;
      }
      sourceParts[index] = prefix + escape(nextPart);
    }
  }
  return sourceParts.join('');
}

function encodeUnderscoreBoundary(text: string, before: string | undefined, after: string | undefined): string {
  // Letter and number input next to an underscore can stop it being a delimiter.
  const entity = (character: string) => '&#' + character.codePointAt(0) + ';';
  if (before === '_') text = text.replace(/^[\p{L}\p{M}\p{N}]/u, entity);
  if (after === '_') text = text.replace(/[\p{L}\p{M}\p{N}]$/u, entity);
  return text;
}

/** Map separately edited visible text nodes to their original Markdown source positions. */
export function patchPreviewInline(snapshot: MarkdownSnapshot, nodes: readonly PhrasingContent[],
  text: PreviewInlineText, math: boolean, accept: (patch: PreviewSourcePatch) => boolean): PreviewSourcePatch | null {
  const leaves: { from: number; to: number; literal: string; padded: string }[] = [];
  const escape = (value: string) => {
    const escaped = escapeReaderPlainText(value);
    return math ? escaped.replace(/\$/gu, '\\$') : escaped;
  };
  function collect(original: readonly PhrasingContent[], edited: PreviewInlineText): boolean {
    if (original.length !== edited.length) return false;
    return original.every((node, index) => {
      const part = edited[index];
      if (node.type !== 'text') {
        return (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete') &&
          typeof part !== 'string' && node.type === part.type && collect(node.children, part.children);
      }
      if (typeof part !== 'string') return false;
      if (part === node.value) return true;
      if (/[\u0000\uD800-\uDFFF]/u.test(part)) return false;
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from === undefined || to === undefined) return false;
      const raw = snapshot.body.slice(from, to);
      const literal = replacePreviewInlineLines(raw, node.value, part, escape);
      const padded = replacePreviewInlineLines(raw, node.value, part, value => encodePreviewEdgeWhitespace(escape(value)));
      if (literal === null || padded === null) return false;
      leaves.push({
        from: from + snapshot.bomOffset, to: to + snapshot.bomOffset, literal,
        padded: encodeUnderscoreBoundary(padded, snapshot.body[from - 1], snapshot.body[to]),
      });
      return true;
    });
  }
  if (!collect(nodes, text) || !leaves.length) return null;
  const { from } = leaves[0];
  const { to } = leaves[leaves.length - 1];
  const expected = snapshot.source.slice(from, to);
  let previousInsert: string | undefined;
  for (const encoding of ['literal', 'padded'] as const) {
    let end = from;
    const insert = leaves.map(leaf => {
      const raw = snapshot.source.slice(end, leaf.from);
      end = leaf.to;
      return raw + leaf[encoding];
    }).join('');
    const patch = { from, to, expected, insert };
    if (insert !== previousInsert && accept(patch)) return patch;
    previousInsert = insert;
  }
  return null;
}
