import assert from 'node:assert/strict';
import test from 'node:test';
import { editorToSavedMarkdownText, markdownToEditorText } from '../../src/core/editor-text.ts';
import { decodeMarkdownBytes, detectPreferredMarkdownLineEnding, encodeMarkdownBytes } from '../../src/core/markdown-source.ts';

test('mixed newline detection counts CRLF as one ending and breaks ties in encounter order', () => {
  assert.equal(detectPreferredMarkdownLineEnding('no newline'), 'lf');
  assert.equal(detectPreferredMarkdownLineEnding('a\nb\r\nc\r\nd\r'), 'crlf');
  assert.equal(detectPreferredMarkdownLineEnding('a\rb\r\nc\nd\r'), 'cr');
  assert.equal(detectPreferredMarkdownLineEnding('a\r\nb\nc\nd\r\ne\r'), 'crlf');
  assert.equal(detectPreferredMarkdownLineEnding('a\rb\r\nc\n'), 'cr');
  assert.equal(detectPreferredMarkdownLineEnding('a\nb\r\nc\r'), 'lf');
});

test('an unchanged mixed copy preserves the exact bytes after editing and undo', () => {
  const bytes = Buffer.from('\ufeff# 标题  \r\n\r\n文字\n末行', 'utf8');
  const { content, format } = decodeMarkdownBytes(bytes);
  assert.equal(format.lineEnding, 'mixed');
  const copy = editorToSavedMarkdownText(markdownToEditorText(content), content, detectPreferredMarkdownLineEnding(content));
  assert.deepEqual(Buffer.from(encodeMarkdownBytes(copy, format.bomByteLength)), bytes);
});

test('saving changed mixed text unifies it or uses the explicit override without changing other bytes', () => {
  const { content, format } = decodeMarkdownBytes(Buffer.from('\ufeff标题  \r\n\r\n正文\n末行', 'utf8'));
  const edited = markdownToEditorText(content).replace('正文', '修改');
  const auto = detectPreferredMarkdownLineEnding(content);
  const saved = (source: string, override?: 'lf' | 'crlf' | 'cr') =>
    Buffer.from(encodeMarkdownBytes(editorToSavedMarkdownText(source, content, auto, override), format.bomByteLength));
  assert.deepEqual(saved(edited), Buffer.from('\ufeff标题  \r\n\r\n修改\r\n末行'));
  assert.deepEqual(saved(edited, 'lf'), Buffer.from('\ufeff标题  \n\n修改\n末行'));
  assert.deepEqual(saved(markdownToEditorText(content), 'cr'), Buffer.from('\ufeff标题  \r\r正文\r末行'));
  assert.deepEqual(saved(edited + '\n'), Buffer.from('\ufeff标题  \r\n\r\n修改\r\n末行\r\n'));
});
