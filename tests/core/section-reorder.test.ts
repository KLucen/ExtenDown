import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSectionReorderPatch, type SectionDropPlacement } from '../../src/core/section-reorder.ts';

function move(source: string, from: number, target: number, placement?: SectionDropPlacement) {
  const patch = buildSectionReorderPatch(source, from, target, placement);
  assert.ok(patch);
  assert.equal(patch.expected, source.slice(patch.start, patch.end));
  return { text: source.slice(0, patch.start) + patch.insert + source.slice(patch.end), selection: patch.selection };
}

test('reorders root sections with their descendants and keeps the preamble', () => {
  const prefix = '\uFEFF---\r\nname: 草稿\r\n---\r\n\r\n前言\r\n\r\n';
  const first = '  # 第一章\r\n\r\n第一章正文。\r\n\r\n## 子章节\r\n\r\n子章节正文。';
  const second = '# 第二章\r\n\r\n第二章正文。';
  const { text, selection } = move(prefix + first + '\r\n\r\n' + second, 0, 2);
  assert.equal(text, prefix + second + '\r\n\r\n' + first);
  assert.equal(selection?.start, text.indexOf('# 第一章'));
});

test('moves a sibling to a specific slot and preserves the final newline', () => {
  const source = '# Parent\n\n## Same\n\nFirst body.\n\n## Middle\n\nSecond body.\n\n## Same\n\nThird body.\n';
  assert.equal(move(source, 3, 1, 'after').text,
    '# Parent\n\n## Same\n\nFirst body.\n\n## Same\n\nThird body.\n\n## Middle\n\nSecond body.\n');
  assert.equal(buildSectionReorderPatch(source, 1, 2, 'before'), undefined);
  assert.equal(buildSectionReorderPatch(source, 3, 2, 'after'), undefined);
  assert.equal(buildSectionReorderPatch(source, 0, 1), undefined);
  assert.equal(buildSectionReorderPatch(source, 2, 2), undefined);
});

test('keeps a Setext heading and its body intact when the boundaries are valid', () => {
  const source = '# Parent\n\nFirst\n-----\n\n> Quote.\n\n## Second\n\n```md\n# Code, not a chapter\n```';
  assert.equal(move(source, 1, 2).text,
    '# Parent\n\n## Second\n\n```md\n# Code, not a chapter\n```\n\nFirst\n-----\n\n> Quote.');
});

test('keeps whitespace-only boundary lines at EOF and preserves trailing text spaces', () => {
  const source = '# First\n\nFirst body.  \n\n# Second\n\nSecond body.\n \t';
  assert.equal(move(source, 1, 0).text, '# Second\n\nSecond body.\n\n# First\n\nFirst body.  \n \t');
});

test('refuses moves that would reparent a sibling or change the meaning of a Markdown block', () => {
  const unevenLevels = '# Top\n\n### Deeper peer\n\n## Shallower peer\n';
  assert.equal(buildSectionReorderPatch(unevenLevels, 1, 2), undefined);
  const setextBoundary = 'Preamble\n# ATX\n\nSetext\n======\n';
  assert.equal(buildSectionReorderPatch(setextBoundary, 1, 0), undefined);
  const unclosedFence = '# First\n\n# Last\n\n```\nUnclosed block';
  assert.equal(buildSectionReorderPatch(unclosedFence, 1, 0), undefined);
});

test('refuses moves that would change which link definition is used', () => {
  const source = '# First\n\n[x]: https://one.invalid\n\n[Link][x]\n\n# Second\n\n[x]: https://two.invalid\n';
  assert.equal(buildSectionReorderPatch(source, 0, 1), undefined);
});
