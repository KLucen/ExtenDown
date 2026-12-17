import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPreviewProjection, resolvePreviewFragment } from '../src/core/preview-projection.ts';
import { renderMath } from '../src/core/plugins/math-engine.ts';
import { extraLanguagesExtension } from '../src/core/plugins/builtin.ts';
import { builtinRawHtmlModule } from '../src/core/plugins/raw-html.ts';
import { PluginRegistry } from '../src/core/plugins/registry.ts';
import { loadAdditionalLanguages } from '../src/core/plugins/reading-extensions.ts';
import { sectionsFromSnapshot } from '../src/core/sections.ts';
import { parseMarkdownSnapshot } from '../src/core/markdown-snapshot.ts';
import { countMarkdownWords } from '../src/core/word-count.ts';
import { markdownAnchorLine, offsetAtLine } from '../src/demo/workspace-links.ts';

function elements(root) {
  const found = [];
  for (const child of root.children ?? []) {
    if (child.type === 'element') found.push(child);
    found.push(...elements(child));
  }
  return found;
}

test('preview projects CommonMark/GFM without showing its frontmatter', () => {
  const source = '\uFEFF---\r\nprivate: HIDDEN_FRONTMATTER\r\n---\r\n# 中文\r\n\r\n**重点** 和 ~~删除~~\r\n\r\n- [x] 完成\r\n\r\n| A | B |\r\n|---|---|\r\n| 中文 | 😀 |\r\n';
  const preview = buildPreviewProjection(source);
  const tags = elements(preview.renderTree);
  for (const name of ['h1', 'strong', 'del', 'table', 'input']) {
    assert.ok(tags.some(element => element.tagName === name), name);
  }
  const checkbox = tags.find(element => element.tagName === 'input');
  assert.equal(checkbox.properties.checked, true);
  assert.equal(checkbox.properties.disabled, true);
  assert.doesNotMatch(JSON.stringify(preview.renderTree), /HIDDEN_FRONTMATTER/);
  assert.equal(preview.headingIds.get(source.indexOf('# 中文') - 1), '中文', 'HAST offsets exclude the UTF-8 BOM character');
});

test('the original HTML cleaning rejects whole dangerous containers and unsafe attributes', () => {
  const source = [
    '<script>SCRIPT_PAYLOAD</script>',
    '<iframe src="https://example.invalid/iframe">FRAME_PAYLOAD</iframe>',
    '<video><table>FOSTER_PAYLOAD<img src="foster.png"></table></video>',
    '<a href="javascript:alert(1)" onclick="alert(1)">可见链接文字</a>',
    '<img src="https://example.invalid/image.png" onerror="alert(1)" alt="外部图片">',
  ].join('\n\n');
  const preview = buildPreviewProjection(source);
  const serialized = JSON.stringify(preview.renderTree);
  assert.doesNotMatch(serialized, /SCRIPT_PAYLOAD|FRAME_PAYLOAD|FOSTER_PAYLOAD|foster\.png|javascript:|onclick|onerror/i);
  assert.match(serialized, /可见链接文字/);
  assert.ok(elements(preview.renderTree).every(element => !['script', 'iframe', 'video'].includes(element.tagName)));
});

test('fragment lookup accepts only titles in the current source, including duplicates and Unicode', () => {
  const { fragments } = buildPreviewProjection('# 中文\n\n## 中文\n\n> # 引文标题\n');
  assert.equal(resolvePreviewFragment('#' + encodeURIComponent('中文'), fragments), '中文');
  assert.equal(resolvePreviewFragment('#中文-1', fragments), '中文-1');
  for (const value of ['#引文标题', '#%E0%A4', '#', 'paper.md#中文', 'file:///paper.md#中文', 'https://example.invalid/#中文', undefined]) {
    assert.equal(resolvePreviewFragment(value, fragments), null);
  }
});

test('numbered headings keep their fragment IDs when they collide with duplicate titles', () => {
  const { headingIds } = buildPreviewProjection('# A\n# A-1\n# A\n# A-2\n# A\n# A-1');
  assert.deepEqual([...headingIds.values()], ['a', 'a-1', 'a-2', 'a-2-1', 'a-3', 'a-1-1']);
});

test('workspace links locate the matching heading after loading a document with CRLF', () => {
  const source = '\uFEFF# 中文\r\n\r\n## 中文\r\n';
  const line = markdownAnchorLine(source, encodeURIComponent('中文-1'));
  assert.equal(line, 3);
  assert.equal(source.slice(offsetAtLine(source, line), -2), '## 中文');
  assert.equal(markdownAnchorLine(source, '中文'), 1);
  assert.equal(markdownAnchorLine(source, 'missing'), undefined);
});

test('math formulas render as a core feature without a plugin', () => {
  const source = [
    'Inline $x^2$',
    ['$$', '\\frac{1}{x}', '$$'].join('\n'),
    '<math><mi>RAW_MARKUP</mi></math>',
    ['~~~text', '$x^2$', '~~~'].join('\n'),
    String.raw`$\href{javascript:alert(1)}{y}$`,
  ].join('\n\n');
  const preview = buildPreviewProjection(source);
  const tags = elements(preview.renderTree);
  const equations = tags.filter(node => node.tagName === 'math');
  assert.equal(equations.length, 3);
  assert.equal(equations.filter(node => node.properties.display === 'block').length, 1);
  assert.ok(tags.some(node => node.tagName === 'mfrac'));
  assert.ok(tags.some(node => node.tagName === 'msup'));
  assert.ok(!tags.some(node => 'href' in node.properties));
  assert.doesNotMatch(JSON.stringify(preview.renderTree), /RAW_MARKUP/);
  assert.ok(!preview.unsupportedExtensions.includes('display-math'));
});

test('==highlight== syntax renders as mark and remains safe inside preview projection', () => {
  const preview = buildPreviewProjection('这是 ==重要内容==。');
  const mark = elements(preview.renderTree).find(node => node.tagName === 'mark');
  assert.ok(mark);
  assert.equal(mark.children[0].value, '重要内容');
});

test('formula fences with attached delimiters preserve following text and CRLF positions', () => {
  const matrix = ['$$\\begin{pmatrix}', '1&2\\\\', '3&4', '\\end{pmatrix}$$'].join('\r\n');
  const source = `正文 $a$\r\n${matrix}\r\n$$b$$\r\n后续正文 $c$\r\n\r\n> $$\r\n> d\r\n> $$\r\n\r\n~~~text\r\n$$literal$$\r\n~~~`;
  const { snapshot, renderTree } = buildPreviewProjection(source);
  const [before, block, next, after] = snapshot.root.children;
  assert.equal(before.type, 'paragraph');
  assert.equal(block.type, 'math');
  assert.equal(source.slice(block.position.start.offset, block.position.end.offset), matrix);
  assert.equal(next.value, 'b');
  assert.equal(after.children.at(-1).value, 'c');
  assert.equal(elements(renderTree).filter(node => node.tagName === 'math').length, 5);
  assert.equal(elements(renderTree).filter(node => node.tagName === 'mtable').length, 1);
});

test('labeled matrix transformation arrows have clearance from adjacent matrices', () => {
  const formula = String.raw`\begin{bmatrix}1&2&3\\2&4&7\end{bmatrix}\xrightarrow{R_2\gets R_2-2R_1}\begin{bmatrix}1&2&3\\0&0&1\end{bmatrix}`;
  const rendered = renderMath(formula, true);
  assert.ok(rendered);
  const nodes = elements(rendered);
  const arrow = nodes.find(node => node.tagName === 'mover');
  assert.ok(arrow);
  const row = nodes.find(node => node.tagName === 'mrow' && node.children.includes(arrow));
  assert.ok(row);
  const index = row.children.indexOf(arrow);
  assert.equal(row.children[index - 1]?.tagName, 'mspace');
  assert.equal(row.children[index - 1]?.properties.width, '1em');
  assert.equal(row.children[index + 1]?.tagName, 'mspace');
  assert.equal(row.children[index + 1]?.properties.width, '1em');

  const simple = renderMath(String.raw`A\xrightarrow{f}B`, false);
  const simpleNodes = elements(simple);
  const simpleArrow = simpleNodes.find(node => node.tagName === 'mover');
  assert.ok(simpleArrow);
  const simpleRow = simpleNodes.find(node => node.tagName === 'mrow' && node.children.includes(simpleArrow));
  assert.notEqual(simpleRow?.children[simpleRow.children.indexOf(simpleArrow) - 1]?.tagName, 'mspace');
});

test('word count counts Chinese characters and English number tokens without Markdown or formula syntax', () => {
  const source = [
    '---', 'title: hidden metadata', '---', '',
    '# 中文标题', '',
    'English words, 123.5 and $R_2\\gets R_2-2R_1$.', '',
    'Inline `codeValue` and [a link](https://example.com).',
  ].join('\n');
  const snapshot = parseMarkdownSnapshot(source);
  assert.equal(countMarkdownWords(snapshot.root), 13);
});

test('display math after an unindented list or quote preserves subsequent outline sections', () => {
  const source = [
    '### 习题 12', '#### 涉及知识点', '- 链方程 $r$',
    '$$', 'x', '$$', '- 基向量 $v$', '',
    '#### 解题思路', '> 特征值', '$$y$$',
    '#### 详细解答', '$$', 'z', '$$',
  ].join('\r\n');
  const { snapshot, renderTree, fragments } = buildPreviewProjection(source);
  const blocks = snapshot.root.children.filter(node => node.type === 'math');
  assert.deepEqual(blocks.map(node => node.value), ['x', 'y', 'z']);
  assert.equal(source.slice(blocks[0].position.start.offset, blocks[0].position.end.offset), '$$\r\nx\r\n$$');
  assert.equal(elements(renderTree).filter(node => node.tagName === 'math').length, 5);
  const { sections } = sectionsFromSnapshot(snapshot);
  assert.deepEqual(sections.map(({ title, parentIndex }) => [title, parentIndex]), [
    ['习题 12', null], ['涉及知识点', 0], ['解题思路', 0], ['详细解答', 0],
  ]);
  assert.equal(resolvePreviewFragment('#详细解答', fragments), '详细解答');
});

test('an unescaped pipe in table math preserves the formula and subsequent cells', () => {
  const source = [
    '| 左 | 右 |', '| :--- | ---: |',
    '| $T|_W$ | $W$ 与 $T$ |',
    'A $|x|$ | B',
    String.raw`| $T\|_W$ | $x$ |`,
    '| `$a` | `b$` | 普通多余列 |',
    '| $5 | $10 | 普通多余列 |',
  ].join('\r\n');
  const { snapshot, renderTree } = buildPreviewProjection(source);
  const [table] = snapshot.root.children;
  const [, recovered, bare, escaped, ordinary, dollars] = table.children;
  assert.deepEqual(table.align, ['left', 'right']);
  assert.equal(recovered.children.length, 2);
  const [restriction] = recovered.children[0].children;
  assert.equal(restriction.type, 'inlineMath');
  assert.equal(restriction.value, 'T|_W');
  assert.equal(source.slice(restriction.position.start.offset, restriction.position.end.offset), '$T|_W$');
  assert.equal(bare.children.length, 2);
  assert.equal(escaped.children.length, 2);
  assert.equal(ordinary.children.length, 3);
  assert.equal(dollars.children.length, 3);
  const tags = elements(renderTree);
  assert.equal(tags.filter(node => node.tagName === 'td').length, 10);
  assert.equal(tags.filter(node => node.tagName === 'math').length, 6);
});

test('preview renders every formula and highlights every recognized code block', () => {
  const math = Array.from({ length: 300 }, (_, i) => `$x_{${i}}$`).join('\n\n');
  const wide = '$$' + 'x+'.repeat(1_100) + 'y$$';
  const code = Array.from({ length: 6 }, (_, i) => `~~~js\n// ${'x'.repeat(39_995 + i)}\nconst value = ${i};\n~~~`);
  const { renderTree } = buildPreviewProjection([math, wide, ...code].join('\n\n'), { highlightCode: true });
  const nodes = elements(renderTree);
  assert.equal(nodes.filter(node => node.tagName === 'math').length, 301);
  assert.equal(nodes.filter(node => node.properties.className?.includes('hljs-keyword')).length, code.length);
});

test('the optional HTML plugin renders allowlisted block tags and filters unsafe content', () => {
  const source = '<div align="center" onclick="alert(1)">安全 <strong>正文</strong></div>\n\n<script>SECRET</script>';
  const registry = new PluginRegistry();
  assert.equal(registry.activate(builtinRawHtmlModule), true);
  const preview = buildPreviewProjection(source, { extensions: registry.list('markdown') });
  const tags = elements(preview.renderTree);
  const div = tags.find(node => node.tagName === 'div');
  assert.ok(div);
  assert.equal(div.properties.align, 'center');
  assert.ok(!('onclick' in div.properties));
  assert.ok(tags.every(node => node.tagName !== 'script'));
  assert.doesNotMatch(JSON.stringify(preview.renderTree), /SECRET/);
});

test('code fences highlight selected languages and keep unsupported code literal', () => {
  const source = ['~~~js', 'const tag = "<script>";', '~~~', '', '~~~unknown', 'const x = 1', '~~~'].join('\n');
  const highlighted = buildPreviewProjection(source, { highlightCode: true });
  const spans = elements(highlighted.renderTree).filter(node => node.tagName === 'span');
  assert.ok(spans.some(span => span.properties.className?.includes('hljs-keyword')));
  assert.ok(spans.some(span => span.properties.className?.includes('hljs-string')));
  assert.ok(!elements(highlighted.renderTree).some(node => node.tagName === 'script'));
  const codes = elements(highlighted.renderTree).filter(node => node.tagName === 'code');
  assert.equal(codes[1].children[0].value, 'const x = 1\n');
});

test('the extra language pack adds code colors only while enabled', async () => {
  const source = ['~~~go', 'package main', '~~~'].join('\n');
  await loadAdditionalLanguages();
  const core = buildPreviewProjection(source, { highlightCode: true });
  const active = buildPreviewProjection(source, { highlightCode: true, extensions: [extraLanguagesExtension] });
  assert.ok(!elements(core.renderTree).some(node => node.tagName === 'span'));
  assert.ok(elements(active.renderTree).some(node => node.properties.className?.includes('hljs-keyword')));
});
