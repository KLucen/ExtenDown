import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSourceCommandPatch, type EditorSelection } from '../../src/core/editor-commands.ts';
import { parseMarkdownSnapshot } from '../../src/core/markdown-snapshot.ts';
import { buildPreviewTextPatch } from '../../src/core/preview-edit.ts';
import { buildMappedPreviewFormatPatch, buildPreviewReplacementPatch, mapPreviewTextSelection } from '../../src/core/preview-selection.ts';

const selection = (start: number, end: number): EditorSelection => ({ start, end, direction: 'backward' });
const selectedSource = (source: string, span?: EditorSelection) => span && source.slice(span.start, span.end);

test('maps a complete selection across inline Markdown while preserving nested delimiters', () => {
  const source = '你好 **world** and *朋友*';
  const text = '你好 world and 朋友';
  const range = mapPreviewTextSelection(parseMarkdownSnapshot(source), 0, text, selection(0, text.length));
  assert.ok(range?.inline);
  assert.equal(range.topLevel, true);
  assert.equal(range.kind, 'paragraph');
  assert.equal(range.inline.direction, 'backward');
  assert.equal(range.replace, undefined);
  assert.equal(selectedSource(source, range.inline), source);
  const patch = buildSourceCommandPatch('format.strike', source, range.inline);
  assert.equal(patch?.insert, `~~${source}~~`);
});

test('allows formatting inside a style, and rejects crossing a partial style boundary', () => {
  const source = 'hello **styled** good';
  const text = 'hello styled good';
  const snapshot = parseMarkdownSnapshot(source);
  assert.equal(selectedSource(source, mapPreviewTextSelection(snapshot, 0, text, selection(6, 12))?.inline), 'styled');
  assert.equal(selectedSource(source, mapPreviewTextSelection(snapshot, 0, text, selection(6, 12))?.replace), 'styled');
  assert.equal(selectedSource(source, mapPreviewTextSelection(snapshot, 0, text, selection(7, 11))?.replace), 'tyle');
  assert.equal(mapPreviewTextSelection(snapshot, 0, text, selection(4, 10))?.inline, undefined);
  assert.equal(mapPreviewTextSelection(snapshot, 0, text, selection(7, 14))?.inline, undefined);
});

test('maps around underline and highlight markup without entering either boundary', () => {
  const source = 'a <u>under ==here==</u> b';
  const text = 'a under here b';
  const snapshot = parseMarkdownSnapshot(source);
  assert.equal(selectedSource(source, mapPreviewTextSelection(snapshot, 0, text, selection(0, text.length))?.inline), source);
  assert.equal(selectedSource(source, mapPreviewTextSelection(snapshot, 0, text, selection(2, 12))?.inline), 'under ==here==');
  assert.equal(mapPreviewTextSelection(snapshot, 0, text, selection(0, 8))?.inline, undefined);
});

test('uses original UTF-16 offsets for BOM, CRLF, Markdown escapes and character references', () => {
  const source = '\uFEFF# Title\r\n\r\nA &amp; \\*B\\* &#x1F680; and 😀';
  const text = 'A & *B* 🚀 and 😀';
  const offset = source.indexOf('A') - 1;
  const snapshot = parseMarkdownSnapshot(source);
  const matched = mapPreviewTextSelection(snapshot, offset, text, selection(2, 10));
  assert.equal(selectedSource(source, matched?.replace), '&amp; \\*B\\* &#x1F680;');
  assert.equal(mapPreviewTextSelection(snapshot, offset, text, selection(9, 10)), undefined);
  assert.equal(mapPreviewTextSelection(snapshot, offset, text, selection(text.length - 1, text.length)), undefined);
  assert.equal(mapPreviewTextSelection(snapshot, offset, 'edited', selection(0, 2)), undefined);
  assert.equal(mapPreviewTextSelection(parseMarkdownSnapshot('e\u0301'), 0, 'e\u0301', selection(0, 1)), undefined);
});

test('protects links, inline code and formulas, including selections that bridge them', () => {
  const source = 'A [label](https://example.com) `code` End';
  const text = 'A label code End';
  const snapshot = parseMarkdownSnapshot(source);
  assert.equal(selectedSource(source, mapPreviewTextSelection(snapshot, 0, text, selection(13, 16))?.replace), 'End');
  for (const [start, end] of [[2, 7], [8, 12], [0, 16]]) {
    const range = mapPreviewTextSelection(snapshot, 0, text, selection(start, end));
    assert.ok(range);
    assert.equal(range.inline, undefined);
    assert.equal(range.replace, undefined);
  }
  assert.equal(mapPreviewTextSelection(parseMarkdownSnapshot('A $a^2$ B'), 0, 'A a2 B', selection(2, 4)), undefined);
});

test('identifies the entire quote or table for a block-level operation', () => {
  const quote = '> - nested **item**';
  const nested = mapPreviewTextSelection(parseMarkdownSnapshot(quote), 4, 'nested item', selection(0, 11));
  assert.equal(nested?.topLevel, false);
  assert.equal(selectedSource(quote, nested?.block), quote);
  assert.equal(selectedSource(quote, nested?.inline), 'nested **item**');

  const table = '| A\\|B | C |\n|---|---|';
  const cell = mapPreviewTextSelection(parseMarkdownSnapshot(table), 0, 'A|B', selection(0, 3));
  assert.equal(cell?.kind, 'tableCell');
  assert.equal(cell.topLevel, false);
  assert.equal(selectedSource(table, cell.block), table);
  assert.equal(selectedSource(table, cell.replace), 'A\\|B');
});

test('cuts plain text, including first words and entire paragraphs, without reinterpreting neighbors', () => {
  const whole = 'remove me\n\n# Keep';
  assert.equal(buildPreviewReplacementPatch(parseMarkdownSnapshot(whole), 0, 'remove me', selection(0, 9), '')?.insert, '');
  const adjacent = 'cut and keep';
  const cut = buildPreviewReplacementPatch(parseMarkdownSnapshot(adjacent), 0, adjacent, selection(0, 3), '');
  assert.equal(cut?.expected, 'cut ');
  assert.equal(cut.insert, '&#32;');

  const marker = 'before # Heading';
  assert.equal(buildPreviewReplacementPatch(parseMarkdownSnapshot(marker), 0, marker, selection(0, 7), ''), undefined);
});

test('pastes literal Markdown punctuation inside a partial styled selection', () => {
  const source = 'a **middle** b';
  const patch = buildPreviewReplacementPatch(parseMarkdownSnapshot(source), 0, 'a middle b', selection(3, 5), '$x$ ==a== &amp; |');
  assert.equal(patch?.expected, 'id');
  assert.equal(patch.insert, '\\$x\\$ \\=\\=a\\=\\= \\&amp; \\|');
  assert.equal(buildPreviewReplacementPatch(parseMarkdownSnapshot(source), 0, 'a middle b', selection(3, 5), 'a\nb'), undefined);
});

test('pastes at either edge or over an entire styled text leaf without changing its delimiters', () => {
  const source = 'a **_first second_** b';
  const text = 'a first second b';
  const snapshot = parseMarkdownSnapshot(source);
  for (const [start, end, expected] of [[2, 7, 'a **_new second_** b'], [8, 14, 'a **_first new_** b'],
    [2, 14, 'a **_new_** b']] as const) {
    const patch = buildPreviewReplacementPatch(snapshot, 0, text, selection(start, end), 'new');
    assert.ok(patch);
    assert.equal(source.slice(0, patch.start) + patch.insert + source.slice(patch.end), expected);
  }
});

test('cuts a complete styled run without leaving delimiters or altering neighboring styles', () => {
  const source = '*a* **_middle_** *b*';
  const patch = buildPreviewReplacementPatch(parseMarkdownSnapshot(source), 0, 'a middle b', selection(2, 8), '');
  assert.equal(patch?.expected, '**_middle_**');
  assert.equal(patch.insert, '');
  const withTrailingSpace = 'first **second**\n\n';
  const cutLast = buildPreviewReplacementPatch(parseMarkdownSnapshot(withTrailingSpace), 0, 'first second', selection(6, 12), '');
  assert.equal(cutLast?.expected, ' **second**');
  assert.equal(cutLast.insert, '&#32;');
  const withLink = '**a [label](https://example.com)**';
  assert.equal(buildPreviewReplacementPatch(parseMarkdownSnapshot(withLink), 0, 'a label', selection(0, 7), ''), undefined);
});

test('cuts text at either styled edge while retaining the remaining visible whitespace and style', () => {
  const source = '**first second** end';
  const snapshot = parseMarkdownSnapshot(source);
  const text = 'first second end';
  assert.equal(buildPreviewReplacementPatch(snapshot, 0, text, selection(0, 5), '')?.insert, '&#32;');
  assert.equal(buildPreviewReplacementPatch(snapshot, 0, text, selection(6, 12), '')?.insert, '&#32;');
});

test('escapes table separators during replacement and preserves neighboring cells', () => {
  const source = '| A | B |\n|---|---|\n| C | D |';
  const patch = buildPreviewReplacementPatch(parseMarkdownSnapshot(source), 0, 'A', selection(0, 1), '|x|');
  assert.equal(patch?.expected, 'A');
  assert.equal(patch.insert, '\\|x\\|');
  assert.equal(buildPreviewReplacementPatch(parseMarkdownSnapshot(source), 0, 'A', selection(0, 1), '')?.insert, '');
});

test('formats a mixed styled range and toggles full nested styles without deleting their children', () => {
  const source = 'hello **world** good';
  const text = 'hello world good';
  const all = selection(0, text.length);
  const snapshot = parseMarkdownSnapshot(source);
  assert.equal(buildMappedPreviewFormatPatch(snapshot, 0, text, all, 'format.bold')?.insert, '**hello **world** good**');
  assert.equal(buildMappedPreviewFormatPatch(snapshot, 0, text, all, 'format.italic')?.insert, '*hello **world** good*');
  assert.equal(buildMappedPreviewFormatPatch(snapshot, 0, text, all, 'format.underline')?.insert, '<u>hello **world** good</u>');
  assert.equal(buildMappedPreviewFormatPatch(snapshot, 0, text, all, 'format.inline-code'), undefined);

  const nested = '**_世界_**';
  const bold = buildMappedPreviewFormatPatch(parseMarkdownSnapshot(nested), 0, '世界', selection(0, 2), 'format.bold');
  assert.equal(bold?.insert, '_世界_');
  const italic = buildMappedPreviewFormatPatch(parseMarkdownSnapshot('**世界**'), 0, '世界', selection(0, 2), 'format.italic');
  assert.equal(italic?.insert, '*世界*');
});

test('formats committed preview text using BOM-aware offsets and whole graphemes', () => {
  const source = '\uFEFF# 章节\r\n\r\n旧文本\r\n';
  const blockStart = source.indexOf('旧文本') - 1;
  const text = '新增 e\u0301 👨‍💻';
  const span = selection(3, 5);
  assert.equal(buildMappedPreviewFormatPatch(parseMarkdownSnapshot(source), blockStart, text, span, 'format.bold'), undefined);

  const typed = buildPreviewTextPatch(source, blockStart, '旧文本', text, false);
  assert.ok(typed);
  const edited = source.slice(0, typed.from) + typed.insert + source.slice(typed.to);
  const snapshot = parseMarkdownSnapshot(edited);
  const patch = buildMappedPreviewFormatPatch(snapshot, blockStart, text, span, 'format.bold');
  assert.ok(patch?.selection);
  assert.equal(patch.expected, 'e\u0301');
  const formatted = edited.slice(0, patch.start) + patch.insert + edited.slice(patch.end);
  assert.equal(formatted, '\uFEFF# 章节\r\n\r\n新增 **e\u0301** 👨‍💻\r\n');
  assert.equal(selectedSource(formatted, patch.selection), 'e\u0301');
  assert.equal(patch.selection.direction, 'backward');
  assert.equal(buildMappedPreviewFormatPatch(snapshot, blockStart, text, selection(3, 4), 'format.bold'), undefined);
  assert.equal(buildMappedPreviewFormatPatch(snapshot, blockStart, text, selection(6, 9), 'format.bold'), undefined);
});

test('toggles underline and highlight markup on a complete preview selection', () => {
  const source = '可选择的文字';
  const span = selection(0, source.length);
  const snapshot = parseMarkdownSnapshot(source);
  for (const [command, formatted] of [
    ['format.underline', `<u>${source}</u>`],
    ['format.highlight', `==${source}==`],
  ] as const) {
    const patch = buildMappedPreviewFormatPatch(snapshot, 0, source, span, command);
    assert.equal(patch?.expected, source);
    assert.equal(patch.insert, formatted);
    const toggled = buildMappedPreviewFormatPatch(parseMarkdownSnapshot(formatted), 0, source, span, command);
    assert.equal(toggled?.expected, formatted);
    assert.equal(toggled.insert, source);
  }
});

test('uses Markdown highlight syntax and maps literal inline code without exposing entities', () => {
  const text = 'hello world good';
  const span = selection(6, 11);
  const marked = buildMappedPreviewFormatPatch(parseMarkdownSnapshot(text), 0, text, span, 'format.highlight');
  assert.equal(marked?.insert, '==world==');
  assert.equal(buildMappedPreviewFormatPatch(parseMarkdownSnapshot('hello ==world== good'), 0, text, span, 'format.highlight')?.insert, 'world');
  assert.equal(buildMappedPreviewFormatPatch(parseMarkdownSnapshot('hello &amp; world'), 0, 'hello & world', selection(6, 7), 'format.inline-code')?.insert, '`&`');
  assert.equal(buildMappedPreviewFormatPatch(parseMarkdownSnapshot('hello `&` world'), 0, 'hello & world', selection(6, 7), 'format.inline-code')?.insert, '&');
});

test('wraps a selected phrase with a validated, encoded link destination', () => {
  const source = 'hello **world** good';
  const text = 'hello world good';
  const snapshot = parseMarkdownSnapshot(source);
  const all = selection(0, text.length);
  const link = buildMappedPreviewFormatPatch(snapshot, 0, text, all, 'format.link', 'docs/参考 (v2).md#介绍');
  assert.equal(link?.insert, '[hello **world** good](<docs/%E5%8F%82%E8%80%83%20(v2).md#%E4%BB%8B%E7%BB%8D>)');
  const url = buildMappedPreviewFormatPatch(snapshot, 0, text, selection(0, 6), 'format.link', 'https://example.com/a(b)?q=%2f&lng=en');
  assert.equal(url?.insert, '[hello](<https://example.com/a(b)?q=%2f&amp;lng=en>)');
  assert.equal(buildMappedPreviewFormatPatch(snapshot, 0, text, all, 'format.link', '#介绍')?.insert,
    '[hello **world** good](<#%E4%BB%8B%E7%BB%8D>)');
  for (const unsupported of [undefined, '', 'javascript:alert(1)', '//example.com', '/local.md']) {
    assert.equal(buildMappedPreviewFormatPatch(snapshot, 0, text, all, 'format.link', unsupported), undefined);
  }
});
