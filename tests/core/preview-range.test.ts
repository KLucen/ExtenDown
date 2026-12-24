import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPreviewRangePatch, type PreviewRangePoint } from '../../src/core/preview-selection.ts';

const at = (blockStart: number, offset: number, text?: string): PreviewRangePoint =>
  text === undefined ? { blockStart, offset } : { blockStart, offset, text };

function replace(source: string, start: PreviewRangePoint, end: PreviewRangePoint, value = '') {
  const patch = buildPreviewRangePatch(source, { start, end }, value);
  assert.ok(patch, 'a verified source patch should be available');
  assert.equal(source.slice(patch.start, patch.end), patch.expected);
  return { patch, text: source.slice(0, patch.start) + patch.insert + source.slice(patch.end) };
}

test('replaces a cross-style range and preserves the unselected sides of its formatting', () => {
  const source = 'aa **bold** and *italic* zz';
  const { patch, text } = replace(source, at(0, 5), at(0, 15), ' X ');
  assert.equal(text, 'aa **bo** X *lic* zz');
  assert.deepEqual(patch.caret, at(0, 8));
  assert.equal(text.slice(0, patch.selection?.start), 'aa **bo** X ');
  assert.equal(replace('plain **bold** end', at(0, 2), at(0, 8), '你').text, 'pl你**ld** end');
});

test('replaces across nested formats while keeping the style which encloses the selection', () => {
  const source = '**aa _bold_ end**';
  assert.equal(replace(source, at(0, 2), at(0, 6), '字').text, '**aa&#23383;_d_ end**');
  assert.equal(replace('a **bold** z', at(0, 2), at(0, 6)).text, 'a  z');
  assert.equal(replace('a <u>under</u> z', at(0, 0), at(0, 4), '新').text, '新<u>der</u> z');
});

test('joins adjacent paragraphs with one patch while retaining BOM, CRLF and untouched blocks', () => {
  const source = '\uFEFF# Title\r\n\r\nFirst **bold**\r\n\r\nMiddle.\r\n\r\n*Italic* last.\r\n\r\n> Keep me  \r\n> as-is.';
  const first = source.indexOf('First') - 1;
  const last = source.indexOf('*Italic*') - 1;
  const { patch, text } = replace(source, at(first, 8, 'First bold'), at(last, 3, 'Italic last.'), '合');
  assert.equal(text, '\uFEFF# Title\r\n\r\nFirst **bo**合*lic* last.\r\n\r\n> Keep me  \r\n> as-is.');
  assert.deepEqual(patch.caret, at(first, 9));
});

test('can remove whole paragraphs and join a paragraph into a simple heading', () => {
  assert.equal(replace('one\n\ntwo\n\n# Other', at(0, 0), at(5, 3)).text, '\n\n# Other');
  assert.equal(replace('## Title ##\n\nParagraph\n\nAnother', at(0, 3), at(13, 4), 'X').text,
    '## TitXgraph ##\n\nAnother');
});

test('deletion can join adjacent runs of the same style or keep exposed spaces', () => {
  assert.equal(replace('**abc** and **def**', at(0, 1), at(0, 9)).text, '**aef**');
  assert.equal(replace('**a**\n\n**b**', at(0, 1), at(7, 0)).text, '**ab**');
  assert.equal(replace('left **right**', at(0, 5), at(0, 10)).text, 'left&#32;');
});

test('retains both styles when their delimiters would otherwise collide after deletion', () => {
  const bold = replace('a **bold run** b *italic run* end', at(0, 7), at(0, 13));
  assert.equal(bold.text, 'a **bold&#32;**_italic run_ end');
  const italic = replace('a _italic run_ b __bold run__ end', at(0, 3), at(0, 15));
  assert.equal(italic.text, 'a _i_**bold run** end');
});

test('keeps exact graphemes and encoded entities when selecting across inline syntax', () => {
  const source = 'a 👩🏽‍💻 **e\u0301nd** &amp;';
  const visible = 'a 👩🏽‍💻 e\u0301nd &';
  const start = at(0, 2, visible);
  const end = at(0, visible.indexOf('nd'), visible);
  assert.equal(replace(source, start, end, '😊').text, 'a 😊**nd** &amp;');
  assert.equal(buildPreviewRangePatch(source, { start: at(0, 3), end }, ''), undefined);
  assert.equal(buildPreviewRangePatch(source, { start, end: at(0, end.offset - 1) }, ''), undefined);
  assert.equal(buildPreviewRangePatch(source, { start: at(0, 2, 'stale text'), end }, ''), undefined);
});

test('protects link, code, image and formula source plus intervening structural blocks', () => {
  for (const source of ['a [link](https://example.com) b', 'a `code` b', 'a ![image](image.png) b', 'a $x^2$ b']) {
    assert.equal(buildPreviewRangePatch(source, { start: at(0, 1), end: at(0, 3) }, 'X'), undefined, source);
  }
  assert.equal(replace('a **bold** b [link](https://example.com)', at(0, 0), at(0, 4), 'X').text,
    'X**ld** b [link](https://example.com)');
  assert.equal(buildPreviewRangePatch('**![image](image.png)bold**', { start: at(0, 0), end: at(0, 4) }, ''),
    undefined, 'an image beside fully selected styled text must not be deleted');
  for (const middle of ['```\nexample\n```', '> quote', '- item', '# Heading', '[ref]: /path']) {
    const source = 'abc\n\n' + middle + '\n\nxyz';
    assert.equal(buildPreviewRangePatch(source, { start: at(0, 1), end: at(source.indexOf('xyz'), 1) }, 'X'),
      undefined, middle);
  }
});

test('pastes literal inline syntax without changing the formatting outside the selection', () => {
  assert.equal(replace('a **bold** b', at(0, 1), at(0, 4), '*[x]* $y$ ==z==').text,
    'a\\*\\[x\\]\\* \\$y\\$ \\=\\=z\\=\\=**ld** b');
});

test('pastes multiple literal lines and keeps the document line ending for soft breaks', () => {
  assert.equal(replace('a **bold**\r\n\r\nNext', at(0, 1), at(0, 4), '\r\n- one\r\ntwo\r\n').text,
    'a\r\n\\- one\r\ntwo\r\n**ld**\r\n\r\nNext');
  const { patch, text } = replace('one\n\ntwo', at(0, 1), at(5, 2), 'A\n\nB');
  assert.equal(text, 'oA&#10;&#10;Bo');
  assert.deepEqual(patch.caret, at(0, 5));
});

test('only replaces changed source and never splits a shared surrogate pair', () => {
  const { patch, text } = replace('before 😀 after', at(0, 7), at(0, 9), '😃');
  assert.equal(text, 'before 😃 after');
  assert.equal(patch.expected, '😀');
  assert.equal(patch.insert, '😃');
});
