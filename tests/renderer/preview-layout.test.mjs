import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPreviewProjection } from '../../src/core/preview-projection.ts';
import { buildPreviewParagraphSplitPatch, collectPreviewEdits } from '../../src/core/preview-edit.ts';
import { addPreviewAnchors, buildPreviewLayout } from '../../src/renderer/preview-layout.ts';

function previewLayout(source, blankOffset) {
  const { renderTree, snapshot } = buildPreviewProjection(source);
  return buildPreviewLayout(renderTree, snapshot.body, blankOffset);
}

function blocks(tree) {
  return tree.children.filter(node => node.type === 'element');
}

test('normal paragraph separation uses the Markdown block margins', () => {
  const { renderTree, snapshot } = buildPreviewProjection('正文\n\n33\n44\n22\n4');
  assert.equal(buildPreviewLayout(renderTree, snapshot.body), renderTree);
});

test('extra blank source lines render between top-level blocks including in CRLF files', () => {
  const [first, spacing, second] = blocks(previewLayout('\uFEFF正文\r\n\t\r\n\r\n\r\n33\r\n44\r\n22\r\n4'));
  assert.equal(first.tagName, 'p');
  assert.equal(spacing.properties.style, '--preview-blank-lines: 2');
  assert.equal(second.position.start.line, 5);
});

test('the Enter target keeps its position between paragraphs after further blank lines', () => {
  const source = '正文\n\n\n\n\n\n33\n44\n22\n4';
  const [first, spacing, draft, second] = blocks(previewLayout(source, 6));
  assert.equal(first.tagName, 'p');
  assert.equal(spacing.properties.style, '--preview-blank-lines: 2');
  assert.equal(draft.properties.dataEmptyDraft, 6);
  assert.equal(second.position.start.line, 7);
});

test('Enter at the start of the first paragraph leaves visible leading blank lines', () => {
  const [spacing, text] = blocks(previewLayout('\n\n正文'));
  assert.equal(spacing.properties.style, '--preview-blank-lines: 2');
  assert.equal(text.position.start.line, 3);
});

test('a reference definition does not add blank spacing to the preview', () => {
  assert.equal(blocks(previewLayout('正文\n\n[ref]: ./other.md\n\n\n结尾')).length, 2);
});

test('preview anchors keep exact offsets and expose editors around protected syntax', () => {
  const source = '\uFEFF# 标题\n\nbefore [link](other.md) after  \nnext';
  const { renderTree, snapshot } = buildPreviewProjection(source);
  const decorated = addPreviewAnchors(renderTree, snapshot.bomOffset, collectPreviewEdits(snapshot));
  const [heading, paragraph] = blocks(decorated);
  assert.equal(heading.properties.dataPreviewAnchor, 1);
  assert.equal(paragraph.properties.dataPreviewAnchor, source.indexOf('before'));
  assert.deepEqual(paragraph.children.map(node => node.tagName), ['span', 'a', 'span', 'br', 'span']);
  assert.equal(paragraph.children[1].properties.href, 'other.md');
  assert.equal(renderTree.children[0].properties.dataPreviewAnchor, undefined);
});

test('tight list items remain visible and receive editable paragraph positions', () => {
  const source = '- [x] body **bold**\n- second';
  const { renderTree, snapshot } = buildPreviewProjection(source);
  const [list] = blocks(addPreviewAnchors(renderTree, snapshot.bomOffset, collectPreviewEdits(snapshot)));
  const [first, second] = blocks(list);
  assert.deepEqual(blocks(first).map(node => node.tagName), ['input', 'p']);
  const [_, paragraph] = blocks(first);
  assert.equal(paragraph.properties.dataPreviewAnchor, source.indexOf('body'));
  assert.equal(paragraph.children[0].value, 'body ');
  assert.equal(blocks(second)[0].children[0].value, 'second');
});

test('a new blank quote paragraph stays before subsequent existing quote text', () => {
  const source = '> abc\n>\n> def';
  const patch = buildPreviewParagraphSplitPatch(source, 2, 'abc', 'abc', { start: 3, end: 3 }, false);
  assert.ok(patch?.empty && patch.container);
  const next = source.slice(0, patch.from) + patch.insert + source.slice(patch.to);
  const { renderTree, snapshot } = buildPreviewProjection(next);
  const [quote] = blocks(addPreviewAnchors(renderTree, 0, collectPreviewEdits(snapshot), {
    offset: patch.nextBlock, container: patch.container,
  }));
  assert.deepEqual(blocks(quote).map(p => p.properties.dataEmptyDraft ?? p.children[0]?.value), ['abc', patch.nextBlock, 'def']);
});
