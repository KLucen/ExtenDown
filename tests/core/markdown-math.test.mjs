import assert from 'node:assert/strict';
import test from 'node:test';
import { renderOfflineHtml } from '../../src/core/export/html-export.ts';
import { parseMarkdownSnapshot } from '../../src/core/markdown-snapshot.ts';
import { buildPreviewProjection } from '../../src/core/preview-projection.ts';
import { sectionsFromSnapshot } from '../../src/core/sections.ts';

const html = source => renderOfflineHtml({ source, name: '数学.md', revision: 1 });

test('punctuation after display fences stays visible without changing TeX, offsets or the next heading', () => {
  for (const suffix of ['。', '．', '.', '，', '！？']) {
    const first = '$$\r\nx^2\r\n$$ ' + suffix;
    const source = '\uFEFF' + [first, '## 第二节', '说明 $x$', '$$y$$' + suffix].join('\r\n\r\n');
    const { snapshot, renderTree, fragments } = buildPreviewProjection(source);
    const blocks = snapshot.root.children.filter(node => node.type === 'math');
    assert.deepEqual(blocks.map(node => node.value), ['x^2', 'y']);
    assert.equal(snapshot.body.slice(blocks[0].position.start.offset, blocks[0].position.end.offset), first);
    assert.equal(sectionsFromSnapshot(snapshot).sections[0].headingRange.start, source.indexOf('## 第二节'));
    assert.ok(fragments.has('第二节'));
    assert.equal(renderTree.children.filter(node => node.tagName === 'math').length, 2);
    const output = html(source);
    assert.equal(output.split(`<mtext>${suffix}</mtext>`).length - 1, 2);
    assert.ok(output.includes('<annotation encoding="application/x-tex">x^2</annotation>'));
    assert.ok(output.includes('<h2 id="第二节">第二节</h2>'));
  }
});

test('broken display math cannot pair with the next section or a fenced code example', () => {
  for (const heading of ['## 第二节', '   #### 第二节', '第二节\n---']) {
    const source = ['$$', 'x^2', '', heading, '', '说明 $x$', '', '$$', 'y', '$$'].join('\n');
    const { snapshot, fragments } = buildPreviewProjection(source);
    assert.ok(fragments.has('第二节'));
    assert.deepEqual(snapshot.root.children.map(node => node.type), ['paragraph', 'heading', 'paragraph', 'math']);
    assert.equal(snapshot.root.children.at(-1).value, 'y');
    assert.match(html(source), /<p>\$\$\nx\^2<\/p>/u);
  }
  const code = parseMarkdownSnapshot('$$\nx\n~~~latex\n$$\n~~~\n$$y$$').root.children;
  assert.deepEqual(code.map(node => node.type), ['paragraph', 'code', 'math']);
  assert.equal(code[1].value, '$$');
});

test('ordinary display math keeps blank lines, macro parameters, escaped dollars and continued equations', () => {
  const value = ['\\def\\foo#1{', '#1', '}', '', '-1', '=', '\\foo{\\$}'].join('\n');
  const source = ['$$', value, '$$', '$$x$$', '$$y$$'].join('\n');
  const blocks = parseMarkdownSnapshot(source).root.children;
  assert.deepEqual(blocks.map(node => [node.type, node.value]), [['math', value], ['math', 'x'], ['math', 'y']]);
});

test('GFM table headers and body cells share math pipe recovery, alignment and exact source ranges', () => {
  const source = [
    '前文', '| $T|_W$ | $W$ | $|x|$ |', '| :--- | :---: | ---: |', '| $T|_W$ | $x$ | 保留 |', '', '## 下节',
  ].join('\r\n');
  const { snapshot, renderTree } = buildPreviewProjection(source);
  const table = snapshot.root.children[1];
  assert.equal(table.type, 'table');
  assert.deepEqual(table.align, ['left', 'center', 'right']);
  for (const row of table.children) {
    assert.equal(row.children.length, 3);
    const formula = row.children[0].children[0];
    assert.equal(formula.type, 'inlineMath');
    assert.equal(source.slice(formula.position.start.offset, formula.position.end.offset), '$T|_W$');
  }
  assert.equal(table.children[0].children[2].children[0].value, '|x|');
  assert.equal(sectionsFromSnapshot(snapshot).sections[0].headingRange.start, source.indexOf('## 下节'));
  assert.ok(renderTree.children.some(node => node.tagName === 'table'));
  const output = html(source);
  assert.equal(output.match(/<th /gu)?.length, 3);
  assert.equal(output.match(/<math /gu)?.length, 5);
  assert.ok(output.includes('<td style="text-align:right">保留</td>'));
  const bare = parseMarkdownSnapshot('> $T|_W$ | B\n> ---|---').root.children[0].children[0];
  assert.equal(bare.type, 'table');
  assert.equal(bare.children[0].children.length, 2);
});

test('math header recovery leaves prices, code, extra columns and malformed separators alone', () => {
  for (const source of [
    '普通段落 | 正文\n\n## 下节',
    '含公式 $|x|$ 的段落\r\n\r\n## 下节',
    'a | b\n',
    '| $5 | $10 |\n|---|',
    '| `$a|b$` | B |\n|---|---|',
    '| $T|_W$ | B | 多余列 |\n|---|---|',
    '| $T|_W$ | B |\n|---|---|:',
    '| $T|_W$ | B |\n|---|oops|',
  ]) assert.notEqual(parseMarkdownSnapshot(source).root.children[0].type, 'table', source);
  assert.equal(parseMarkdownSnapshot('$T|_W$\n---').root.children[0].type, 'heading');
  const valid = parseMarkdownSnapshot('| $5 | $10 |\n|---|---|').root.children[0];
  assert.deepEqual(valid.children[0].children.map(cell => cell.children[0].value), ['$5', '$10']);
});
