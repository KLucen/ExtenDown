import assert from 'node:assert/strict';
import test from 'node:test';
import type { EditorCommandId, SourcePatch } from '../../src/core/editor-commands.ts';
import { parseMarkdownSnapshot } from '../../src/core/markdown-snapshot.ts';
import { buildPreviewBlockCommandPatch } from '../../src/core/preview-block-commands.ts';
import { mapPreviewTextSelection } from '../../src/core/preview-selection.ts';

function command(source: string, blockStart: number, visibleText: string, selected: string, id: EditorCommandId) {
  const snapshot = parseMarkdownSnapshot(source);
  const start = visibleText.indexOf(selected);
  const selection = { start, end: start + selected.length, direction: 'forward' } as const;
  const mapped = mapPreviewTextSelection(snapshot, blockStart, visibleText, selection);
  assert.ok(mapped);
  return buildPreviewBlockCommandPatch(snapshot, id, mapped);
}

function apply(source: string, patch?: SourcePatch) {
  assert.ok(patch);
  assert.equal(source.slice(patch.start, patch.end), patch.expected);
  return source.slice(0, patch.start) + patch.insert + source.slice(patch.end);
}

test('converts a selected paragraph while retaining its Markdown, BOM and preamble', () => {
  const bom = '\uFEFFplain word\r\n\r\n# Next';
  assert.equal(apply(bom, command(bom, 0, 'plain word', 'word', 'paragraph.heading')), '\uFEFF## plain word\r\n\r\n# Next');
  const prefix = '\uFEFF---\r\nname: 草稿\r\n---\r\n\r\n';
  const source = prefix + 'a **word**\r\n\r\n# Next';
  for (const [id, marker] of [['paragraph.heading', '## '], ['paragraph.quote', '> '],
    ['paragraph.bullet', '- '], ['paragraph.task', '- [ ] ']] as const) {
    assert.equal(apply(source, command(source, prefix.length - 1, 'a word', 'word', id)), prefix + marker + 'a **word**\r\n\r\n# Next');
  }
});

test('only converts top-level paragraphs and refuses a conversion that merges an adjacent list', () => {
  const source = 'paragraph\n\n- neighboring item';
  assert.equal(command(source, 0, 'paragraph', 'para', 'paragraph.bullet'), undefined);
  const quote = 'paragraph\n\n> next';
  assert.ok(command(quote, 0, 'paragraph', 'para', 'paragraph.quote'));
  assert.equal(command('> quote', 2, 'quote', 'quote', 'paragraph.heading'), undefined);
  assert.equal(command('# Heading\n', 0, 'Heading', 'Heading', 'paragraph.quote'), undefined);
  assert.equal(command('line one\nline two', 0, 'line one\nline two', 'one', 'paragraph.heading'), undefined);
});

test('inserts table and Mermaid as root blocks after the enclosing quote, list or table', () => {
  const tableSource = '> - alpha\n\n# Following';
  const table = command(tableSource, 4, 'alpha', 'pha', 'insert.table');
  const expanded = apply(tableSource, table);
  assert.match(expanded, /^> - alpha\n\n\| 列一 \| 列二 \|.*\n\n# Following$/su);
  assert.equal(expanded.slice(table?.selection?.start, table?.selection?.end), '列一');
  const mermaidSource = '| A | B |\r\n|---|---|\r\n\r\n# Following';
  const expandedMermaid = apply(mermaidSource, command(mermaidSource, 0, 'A', 'A', 'insert.mermaid'));
  assert.match(expandedMermaid, /^\| A \| B \|\r\n\|---\|---\|\r\n\r\n```mermaid\r\n.*\r\n```\r\n\r\n# Following$/su);
});

test('wraps only a safe inline selection as math and leaves styled neighbors intact', () => {
  const source = 'hello **equation x^2 here** good\n\n# Following';
  assert.equal(apply(source, command(source, 0, 'hello equation x^2 here good', 'x^2', 'insert.math')),
    'hello **equation $x^2$ here** good\n\n# Following');
  assert.equal(command(source, 0, 'hello equation x^2 here good', 'hello equation x^2 here good', 'insert.math'), undefined);
  assert.equal(command('a \\$ b', 0, 'a $ b', '$', 'insert.math'), undefined);
});

test('replaces a safe plain selection with a fence while preserving text on both sides', () => {
  const source = 'first abc last\n\n# Following';
  const patch = command(source, 0, 'first abc last', 'abc', 'insert.code');
  const expanded = apply(source, patch);
  assert.equal(expanded, 'first \n\n```\nabc\n```\n\n last\n\n# Following');
  assert.equal(expanded.slice(patch?.selection?.start, patch?.selection?.end), 'abc');
  assert.equal(command('first **abc** last', 0, 'first abc last', 'abc', 'insert.code'), undefined);
  assert.equal(command('first # Chapter', 0, 'first # Chapter', 'first', 'insert.code'), undefined);
  assert.equal(command('> abc', 2, 'abc', 'abc', 'insert.code'), undefined);
});
