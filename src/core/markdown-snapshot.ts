import type { Root } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { remarkHighlightSyntax } from './markdown-highlight.ts';
import { remarkMathFences } from './markdown-math.ts';

function processor(source: string) {
  return unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, 'yaml')
    .use(remarkMath).use(remarkMathFences).use(remarkHighlightSyntax, { source });
}

/** Parser tree and exact source travel together. Consumers must not mutate the tree. */
export interface MarkdownSnapshot {
  readonly source: string;
  readonly body: string;
  readonly bomOffset: 0 | 1;
  readonly root: Root;
}

// Retain the active source revision and its immediate predecessor for preview edits.
const snapshots: MarkdownSnapshot[] = [];

export function parseMarkdownSnapshot(source: string, _options: { readonly math?: boolean } = {}): MarkdownSnapshot {
  const cached = snapshots.find(snapshot => snapshot.source === source);
  if (cached) return cached;
  const bomOffset = source.startsWith('\uFEFF') ? 1 : 0;
  const body = source.slice(bomOffset);
  const coreProcessor = processor(body);
  const root = coreProcessor.parse(body) as Root;
  const transformed = coreProcessor.runSync(root) as Root;
  const snapshot: MarkdownSnapshot = { source, body, bomOffset, root: transformed };
  snapshots.unshift(snapshot);
  if (snapshots.length > 2) snapshots.pop();
  return snapshot;
}
