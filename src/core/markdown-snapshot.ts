import type { Root } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, 'yaml');
const mathProcessor = processor().use(remarkMath);

/** Parser tree and exact source travel together. Consumers must not mutate the tree. */
export interface MarkdownSnapshot {
  readonly source: string;
  readonly body: string;
  readonly bomOffset: 0 | 1;
  readonly root: Root;
}

// Keep an active reading revision and its successor while a preview edit is
// in flight. Separate dialects prevent optional math detection from evicting
// the tree used by rendering and navigation.
const snapshots: [MarkdownSnapshot[], MarkdownSnapshot[]] = [[], []];

export function parseMarkdownSnapshot(source: string, { math = false } = {}): MarkdownSnapshot {
  const recent = snapshots[Number(math)];
  const cached = recent.find(snapshot => snapshot.source === source);
  if (cached) return cached;
  const bomOffset = source.startsWith('\uFEFF') ? 1 : 0;
  const body = source.slice(bomOffset);
  const snapshot: MarkdownSnapshot = { source, body, bomOffset, root: (math ? mathProcessor : processor).parse(body) as Root };
  recent.unshift(snapshot);
  if (recent.length > 2) recent.pop();
  return snapshot;
}
