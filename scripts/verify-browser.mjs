import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { chromium } from 'playwright';
import { preview } from 'vite';

const server = await preview({ logLevel: 'error', preview: { port: 0 } });
const address = server.httpServer.address();
assert.ok(address && typeof address === 'object');
const origin = `http://127.0.0.1:${address.port}`;
let browser;

async function openDocument(page, source) {
  await page.goto(origin);
  await page.locator('input[type=file]').setInputFiles({
    name: 'regression.md', mimeType: 'text/markdown', buffer: Buffer.from(source),
  });
  return page.getByRole('region', { name: '排版预览' });
}

async function readDownload(download) {
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function pngSize(bytes) {
  const image = Buffer.from(bytes);
  assert.equal(image.subarray(1, 4).toString(), 'PNG');
  return [image.readUInt32BE(16), image.readUInt32BE(20)];
}

function commandPackage(name, id) {
  const manifest = { schemaVersion: 1, id, name, version: '1.0.0', hostApi: '^1.0.0',
    kind: 'command', entry: 'plugin.js', contributes: [id], permissions: [], dependencies: {} };
  return Buffer.from(zipSync({
    'manifest.json': Buffer.from(JSON.stringify(manifest)),
    'plugin.js': Buffer.from('function run() { return { message: "ok" }; }'),
  }));
}

try {
  const channel = process.env.PLAYWRIGHT_CHANNEL;
  browser = await chromium.launch(channel ? { channel } : {});

  await test('startup view preferences persist and the status bar counts Markdown words', async () => {
    const page = await browser.newPage({ viewport: { width: 1240, height: 720 } });
    try {
      const source = '# 中文标题\n\nEnglish words, 123.5 and $R_2\\gets R_2-2R_1$.';
      await openDocument(page, source);
      await page.locator('.workspace[data-mode="split"]').waitFor();
      await page.getByRole('button', { name: '收起文档目录' }).waitFor();
      await page.getByText('字数 8', { exact: true }).waitFor();

      for (const [mode, outline] of [
        ['source', 'collapsed'],
        ['split', 'expanded'],
        ['preview', 'collapsed'],
      ]) {
        await page.getByRole('button', { name: '设置', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: '设置', exact: true });
        await dialog.getByLabel('默认显示模式').selectOption(mode);
        await dialog.getByLabel('默认文档目录').selectOption(outline);
        await dialog.getByRole('button', { name: '关闭设置' }).click();
        await page.reload();
        await page.locator('.workspace[data-mode="' + mode + '"]').waitFor();
        await page.getByRole('button', {
          name: outline === 'expanded' ? '收起文档目录' : '展开文档目录',
        }).waitFor();
      }
    } finally {
      await page.close();
    }
  });

  await test('reading scroll tracks the visible outline without moving the caret or opening collapsed branches', async () => {
    const page = await browser.newPage({ viewport: { width: 1240, height: 720 } });
    try {
      const matrix = '$$\\begin{matrix}' + Array.from({ length: 10 }, (_, i) => i).join('\\\\') + '\\end{matrix}$$';
      const chapters = Array.from({ length: 60 }, (_, i) =>
        [`## 习题 ${i}`, matrix, '### 解题思路', '正文', '> ### 引用中的标题', matrix].join('\n\n'));
      const source = ['# 讲义', ...chapters, '## 附录', '## 结束'].join('\r\n\r\n');
      const reading = await openDocument(page, '\uFEFF' + source);
      const headings = reading.locator('article > :is(h1,h2,h3)');
      const outline = page.locator('.outline-scroll');
      const modes = page.getByRole('group', { name: '编辑视图' });
      const scrollToHeading = index => headings.nth(index).evaluate(heading => {
        const pane = heading.closest('.reading-scroll');
        pane.scrollTop += heading.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12;
      });
      async function expectCurrent(index) {
        await page.waitForFunction(index => {
          const current = document.querySelector('.outline-link[aria-current="location"]');
          if (current?.dataset.outlineKey !== String(index)) return false;
          const bounds = current.closest('.outline-scroll').getBoundingClientRect();
          const row = current.getBoundingClientRect();
          return row.height > 0 && row.top >= bounds.top && row.bottom <= bounds.bottom;
        }, index, { timeout: 5000 });
      }
      await expectCurrent(0);
      const caret = page.locator('.statusbar span').first();
      const before = await caret.textContent();
      await scrollToHeading(92);
      await expectCurrent(92);
      assert.equal(await caret.textContent(), before);
      await outline.locator('[data-outline-row="91"] .outline-disclosure').click();
      await expectCurrent(91);
      await scrollToHeading(24);
      await expectCurrent(24);
      await scrollToHeading(92);
      await expectCurrent(91);
      assert.equal(await outline.locator('[data-outline-row="91"] .outline-disclosure').getAttribute('aria-expanded'), 'false');
      await outline.locator('[data-outline-key="53"]').click();
      // Wait for CodeMirror to replace its estimated line heights and the
      // resulting scroll events to settle before checking both panes.
      await page.waitForFunction(() => [...document.querySelectorAll('.cm-line')].some(line => {
        const bounds = line.closest('.cm-scroller').getBoundingClientRect();
        const top = line.getBoundingClientRect().top;
        return line.textContent === '## 习题 26' && top >= bounds.top && top < bounds.bottom;
      }), null, { timeout: 5000 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expectCurrent(53);
      const top = await headings.nth(53).evaluate(heading =>
        heading.getBoundingClientRect().top - heading.closest('.reading-scroll').getBoundingClientRect().top);
      assert.ok(Math.abs(top - 16) <= 1);
      await page.getByRole('button', { name: '同步滚动' }).click();
      await scrollToHeading(104);
      await expectCurrent(104);
      await modes.getByRole('button', { name: '预览', exact: true }).click();
      await page.getByRole('button', { name: '收起文档目录' }).click();
      await scrollToHeading(40);
      await page.getByRole('button', { name: '展开文档目录' }).click();
      await expectCurrent(40);
      const previousSelection = await caret.textContent();
      await modes.getByRole('button', { name: '源码', exact: true }).click();
      await expectCurrent(40);
      await page.waitForFunction(() => [...document.querySelectorAll('.cm-line')].some(line => {
        const bounds = line.closest('.cm-scroller').getBoundingClientRect();
        const top = line.getBoundingClientRect().top;
        return line.textContent === '### 解题思路' && top >= bounds.top && top < bounds.top + 45;
      }), null, { timeout: 5000 });
      assert.equal(await caret.textContent(), previousSelection);
      await modes.getByRole('button', { name: '预览', exact: true }).click();
      await expectCurrent(40);
      // The initial batches have their own temporary scroll limit.
      await headings.nth(122).waitFor();
      // A scaled WebView2 can report a small remaining gap even at its limit.
      await page.locator('.reading-scroll').evaluate(pane => {
        pane.scrollTop = pane.scrollHeight - pane.clientHeight - 2;
      });
      await expectCurrent(122);
      await page.locator('.reading-scroll').evaluate(pane => { pane.scrollTop = pane.scrollHeight; });
      await expectCurrent(122);
      await outline.locator('[data-outline-key="121"]').click();
      await expectCurrent(121);
      await page.locator('input[type=file]').setInputFiles({
        name: 'next.md', mimeType: 'text/markdown', buffer: Buffer.from(source.replace('# 讲义', '# 新文档')),
      });
      await reading.getByRole('heading', { name: '新文档' }).waitFor();
      await expectCurrent(0);
      assert.equal(await page.locator('.reading-scroll').evaluate(pane => pane.scrollTop), 0);
    } finally {
      await page.close();
    }
  });

  await test('a document first opened in preview keeps its heading when the source becomes visible', async () => {
    const page = await browser.newPage();
    try {
      const modes = page.getByRole('group', { name: '编辑视图' });
      const reading = await openDocument(page, '# 介绍');
      await modes.getByRole('button', { name: '预览', exact: true }).click();
      const source = Array.from({ length: 100 }, (_, i) => '## 第 ' + i + ' 节\n\n' + '内容\n\n'.repeat(8)).join('');
      await page.locator('input[type=file]').setInputFiles({
        name: 'long.md', mimeType: 'text/markdown', buffer: Buffer.from(source),
      });
      const section = i => '第 ' + i + ' 节';
      const checkSource = i => page.waitForFunction(title => [...document.querySelectorAll('.cm-line')].some(line => {
        const bounds = line.closest('.cm-scroller').getBoundingClientRect();
        const top = line.getBoundingClientRect().top;
        return line.textContent === '## ' + title && top >= bounds.top && top < bounds.bottom;
      }), section(i), { timeout: 5000 });
      // Dispatch the three clicks without waiting for the next preview batch.
      await page.locator('[data-outline-key="90"]').evaluate(async button => {
        button.click();
        await Promise.resolve();
        document.querySelector('[aria-label="收起文档目录"]').click();
        await Promise.resolve();
        document.querySelector('.status-view-modes [aria-label="源码"]').click();
      });
      await checkSource(90);
      await modes.getByRole('button', { name: '预览', exact: true }).click();
      await page.getByRole('button', { name: '展开文档目录' }).click();
      await page.locator('[data-outline-key="90"][aria-current]').waitFor({ timeout: 5000 });
      await page.waitForFunction(() => {
        const heading = document.querySelectorAll('.reading-scroll h2')[90];
        if (!heading) return false;
        const bounds = heading.closest('.reading-scroll').getBoundingClientRect();
        const rect = heading.getBoundingClientRect();
        return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
      }, null, { timeout: 5000 });
      await reading.getByRole('heading', { name: section(53), exact: true }).evaluate(h => h.scrollIntoView());
      await page.locator('[data-outline-key="53"][aria-current]').waitFor({ timeout: 5000 });
      await modes.getByRole('button', { name: '并排', exact: true }).click();
      await checkSource(53);
      assert.equal(await page.locator('.outline-link[aria-current]').textContent(), section(53));

      // A reader who scrolls elsewhere while a jump waits for more blocks
      // should still be there once the destination finishes rendering.
      await modes.getByRole('button', { name: '源码', exact: true }).click();
      await modes.getByRole('button', { name: '预览', exact: true }).evaluate(async button => {
        button.click();
        await Promise.resolve();
        document.querySelector('[data-outline-key="90"]').click();
        await Promise.resolve();
        document.querySelectorAll('.reading-scroll h2')[1].scrollIntoView();
      });
      await reading.getByRole('heading', { name: section(99), exact: true }).waitFor();
      await page.locator('[data-outline-key="1"][aria-current]').waitFor({ timeout: 5000 });
    } finally {
      await page.close();
    }
  });

  await test('navigation expands a hidden heading and ignores headings inside quotes', async () => {
    const page = await browser.newPage();
    try {
      const source = ['# 题目', '[答案](#参考答案)', '> ## 引用标题', '<details><summary>展开</summary>',
        '## 参考答案', '正文', '</details>', '## 结束', '尾段\n\n'.repeat(40)].join('\n\n');
      const reading = await openDocument(page, source);
      await page.getByRole('group', { name: '编辑视图' }).getByRole('button', { name: '预览', exact: true }).click();
      const answer = reading.getByRole('heading', { name: '参考答案' });
      await page.locator('.outline-link').getByText('参考答案', { exact: true }).click();
      await answer.waitFor();
      assert.equal(await page.locator('.outline-link[aria-current]').textContent(), '参考答案');
      await reading.locator('summary').click();
      await reading.getByRole('link', { name: '答案' }).click();
      await answer.waitFor();
      assert.equal(await page.locator('.outline-link').count(), 3);
    } finally {
      await page.close();
    }
  });

  await test('formula fences and pipes preserve the outline, table headings and exported HTML', async () => {
    const page = await browser.newPage();
    try {
      const source = ['# 开始', '$$\nx^2\n$$。', '## 表格', '| $T|_W$ | $W$ |\n| --- | --- |\n| $a|b$ | 后续内容 |',
        '$$\n未闭合', '## 最后一节', '说明 $x$', '$$\ny\n$$'].join('\r\n\r\n');
      const reading = await openDocument(page, source);
      await reading.getByRole('heading', { name: '最后一节' }).waitFor({ timeout: 5000 });
      assert.deepEqual(await page.locator('.outline-link').allTextContents(), ['开始', '表格', '最后一节']);
      assert.deepEqual(await reading.locator('th math annotation').allTextContents(), ['T|_W', 'W']);
      assert.equal(await reading.locator('td').last().textContent(), '后续内容');
      assert.deepEqual(await reading.locator('math annotation').allTextContents(), ['x^2', 'T|_W', 'W', 'a|b', 'x', 'y']);
      assert.match(await reading.locator('article').textContent(), /。/u);

      await page.getByRole('button', { name: '导出', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '导出文档' });
      await dialog.getByRole('radio', { name: 'HTML', exact: true }).check();
      const download = page.waitForEvent('download');
      await dialog.getByRole('button', { name: '导出 HTML' }).click();
      const html = (await readDownload(await download)).toString();
      const exported = await page.evaluate(markup => {
        const document = new DOMParser().parseFromString(markup, 'text/html');
        return {
          headings: [...document.querySelectorAll('h2')].map(h => h.textContent),
          formulas: document.querySelectorAll('math').length,
          headers: document.querySelectorAll('th math').length,
        };
      }, html);
      assert.deepEqual(exported, { headings: ['表格', '最后一节'], formulas: 6, headers: 2 });
    } finally {
      await page.close();
    }
  });

  await test('Mermaid figures survive preview layout and invalid diagrams retain source', async () => {
    const page = await browser.newPage();
    try {
      const source = [
        '```mermaid\nflowchart TB\n  A[开始] --> B[完成]\n```',
        '~~~Mermaid\nsequenceDiagram\n  A->>B: 发送消息\n~~~',
        '> ```mermaid\n> erDiagram\n> PERSON ||--o{ NOTE : writes\n> ```',
        '```mermaid\nflowchart LR\n  X --> [\n```',
        '```mermaid\npie title 分布\n  "文档" : 3\n```',
      ].join('\n\n');
      const reading = await openDocument(page, source);
      await page.waitForFunction(() => [...document.querySelectorAll('.preview-pane img.mermaid-diagram')]
        .filter(image => image.naturalWidth > 0).length === 4);
      const figures = reading.locator('figure.preview-code-card');
      assert.equal(await figures.first().getAttribute('data-preview-anchor'), '0');
      assert.equal(await figures.nth(2).getAttribute('data-preview-anchor'), String(source.indexOf('```mermaid', source.indexOf('> '))));
      await figures.nth(3).getByText('Mermaid 图表无法渲染，已显示源码。').waitFor();
      assert.match(await figures.nth(3).locator('pre').textContent(), /X --> \[/u);
    } finally {
      await page.close();
    }
  });

  await test('all Mermaid diagrams are shown in preview and exported HTML', async () => {
    const page = await browser.newPage();
    try {
      const diagrams = Array.from({ length: 18 }, (_, index) =>
        `~~~mermaid\nflowchart LR\n  A[开始 ${index}] --> B[完成 ${index}]\n~~~`);
      const edges = Array.from({ length: 162 }, (_, index) => `  A --> B${index}[${'字'.repeat(36)} ${index}]`);
      diagrams.push(['~~~mermaid', 'flowchart LR', ...edges, '~~~'].join('\n'));
      await openDocument(page, diagrams.join('\n\n'));
      const images = page.locator('.preview-pane img.mermaid-diagram');
      await images.nth(18).waitFor({ state: 'attached' });
      assert.equal(await images.count(), diagrams.length);
      await page.evaluate(() => Promise.all([...document.querySelectorAll('.preview-pane img.mermaid-diagram')].map(image => image.decode())));

      await page.getByRole('button', { name: '导出', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '导出文档' });
      await dialog.getByRole('radio', { name: 'HTML', exact: true }).check();
      const download = page.waitForEvent('download');
      await dialog.getByRole('button', { name: '导出 HTML' }).click({ timeout: 60_000 });
      const html = (await readDownload(await download)).toString();
      assert.equal([...html.matchAll(/<img class="mermaid-diagram"/gu)].length, diagrams.length);
    } finally {
      await page.close();
    }
  });

  await test('image export previews the same ZIP parts it saves and HTML keeps working links', async () => {
    const page = await browser.newPage();
    try {
      const source = '# 导出回归\n\n[引用链接](https://example.com/example)\n\n' +
        Array.from({ length: 55 }, (_, index) => `第 ${index + 1} 段测试正文。`).join('\n\n');
      await (await openDocument(page, source)).getByRole('heading', { name: '导出回归' }).waitFor();
      await page.getByRole('button', { name: '导出', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '导出文档' });

      await dialog.getByRole('radio', { name: 'HTML', exact: true }).check();
      const link = dialog.frameLocator('iframe').getByText('引用链接', { exact: true });
      await link.waitFor();
      assert.equal(await link.getAttribute('href'), null);
      const htmlDownload = page.waitForEvent('download');
      await dialog.getByRole('button', { name: '导出 HTML' }).click();
      assert.match((await readDownload(await htmlDownload)).toString(), /href="https:\/\/example\.com\/example"/u);

      await dialog.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: '导出', exact: true }).click();
      await dialog.getByRole('radio', { name: 'PNG', exact: true }).check();
      await dialog.getByLabel('清晰度').selectOption('1');
      await dialog.getByLabel('分段图片（ZIP）').check();
      const firstPart = dialog.getByRole('img', { name: '第 1 段排版' });
      await firstPart.waitFor();
      const expected = await firstPart.evaluate(async image => {
        await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      });
      assert.equal(expected[0], 900);
      await dialog.getByRole('button', { name: '下一段' }).click();
      await dialog.getByRole('img', { name: '第 2 段排版' }).waitFor();
      const zipDownload = page.waitForEvent('download');
      await dialog.getByRole('button', { name: '导出 PNG' }).click();
      const parts = unzipSync(await readDownload(await zipDownload));
      assert.ok(Object.keys(parts).length > 1);
      assert.deepEqual(pngSize(parts['page-001.png']), expected);
    } finally {
      await page.close();
    }
  });

  await test('replacement feedback expires on edits and replacement text stays with its document', async () => {
    const page = await browser.newPage();
    try {
      const reading = await openDocument(page, '# 第一份\n\nalpha alpha');
      await reading.getByRole('heading', { name: '第一份' }).waitFor();
      await page.getByRole('button', { name: '查找', exact: true }).click();
      await page.getByRole('button', { name: '替换', exact: true }).click();
      const form = page.getByRole('form', { name: '查找替换' });
      await form.getByLabel('查找源码文字').fill('alpha');
      const replacement = form.getByLabel('替换为');
      await replacement.fill('beta');
      const replaceAll = form.getByRole('button', { name: '全部替换' });
      await replaceAll.click();
      await form.getByText('已替换 2 处').waitFor({ timeout: 5000 });
      await page.locator('.cm-content').press('Control+z');
      await form.getByText('2 处匹配').waitFor({ timeout: 5000 });
      assert.equal(await replacement.inputValue(), 'beta');
      await replaceAll.click();
      await form.getByText('已替换 2 处').waitFor({ timeout: 5000 });
      await page.locator('input[type=file]').setInputFiles({
        name: 'next.md', mimeType: 'text/markdown', buffer: Buffer.from('# 第二份\n\nalpha'),
      });
      await page.getByRole('button', { name: '丢弃并切换' }).click();
      await reading.getByRole('heading', { name: '第二份' }).waitFor();
      assert.equal(await replacement.inputValue(), '');
      assert.equal(await form.getByLabel('查找源码文字').inputValue(), 'alpha');
      assert.equal(await form.getByRole('status').textContent(), '1 处匹配');
    } finally {
      await page.close();
    }
  });

  await test('preview search follows the view, ignores buttons and reveals the matching text', async () => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 680 } });
    try {
      const tallParagraph = ['正文命中', ...Array.from({ length: 75 }, (_, index) => `段内第 ${index + 1} 行`),
        '正文命中'].join('  \n');
      const source = `[链接](source-only-path)\n\n${tallParagraph}\n\n\`\`\`js\nconsole.log(1)\n\`\`\``;
      await openDocument(page, source);
      await page.getByRole('button', { name: '查找', exact: true }).click();
      await page.getByLabel('查找源码文字').fill('source-only-path');
      await page.getByRole('form', { name: '查找', exact: true }).getByText('1 处匹配').waitFor();
      await page.getByRole('group', { name: '编辑视图' }).getByRole('button', { name: '预览', exact: true }).click();
      const form = page.getByRole('form', { name: '查找预览' });
      const query = form.getByLabel('查找预览文字');
      await form.getByText('无匹配').waitFor();
      assert.equal(await query.inputValue(), 'source-only-path');

      await query.fill('复制代码');
      await form.getByText('无匹配').waitFor();
      await query.fill('正文命中');
      await form.getByText('0 / 2').waitFor();
      for (const match of [1, 2]) {
        await form.getByRole('button', { name: '下一处' }).click();
        await form.getByText(`${match} / 2`).waitFor();
        await page.waitForFunction(() => {
          const selection = document.getSelection();
          const scroll = document.querySelector('.reading-scroll')?.getBoundingClientRect();
          if (selection?.toString() !== '正文命中' || !scroll) return false;
          const range = selection.getRangeAt(0).getBoundingClientRect();
          return range.top >= scroll.top && range.bottom <= scroll.bottom;
        });
      }
    } finally {
      await page.close();
    }
  });

  await test('a corrupt command record can be removed without blocking healthy plugins', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(origin);
      await page.evaluate(() => new Promise((resolve, reject) => {
        const request = indexedDB.open('extendown-code-plugins', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('plugins');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction('plugins', 'readwrite');
          transaction.oncomplete = () => { database.close(); resolve(); };
          transaction.onabort = () => { database.close(); reject(transaction.error); };
          transaction.objectStore('plugins').put({ current: null }, 'org.audit.damaged');
        };
      }));
      await page.reload();
      await page.getByRole('button', { name: '设置', exact: true }).click();
      const settings = page.getByRole('dialog', { name: '设置', exact: true });
      await settings.getByRole('button', { name: '插件', exact: true }).click();
      const remove = settings.getByRole('button', { name: '移除损坏记录 org.audit.damaged' });
      await remove.waitFor();
      await settings.locator('input[accept=".edplugin"]').setInputFiles({
        name: 'example.edplugin', mimeType: 'application/zip', buffer: commandPackage('回归命令', 'org.audit.valid'),
      });
      const healthyPlugin = settings.locator('.script-plugin').filter({ has: page.getByText('回归命令', { exact: true }) });
      await healthyPlugin.getByRole('button', { name: '启用', exact: true }).click();
      await page.getByRole('dialog', { name: '启用插件' }).getByRole('button', { name: '启用', exact: true }).click();
      await healthyPlugin.getByRole('button', { name: '停用', exact: true }).waitFor();

      await remove.click();
      await page.getByRole('dialog', { name: '移除损坏的插件记录' }).getByRole('button', { name: '移除记录' }).click();
      await remove.waitFor({ state: 'detached' });
      await healthyPlugin.getByRole('button', { name: '停用', exact: true }).waitFor();
    } finally {
      await page.close();
    }
  });

  await test('PDF and images include nested disclosures without changing the reader or HTML', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const page = await browser.newPage();
    try {
      const source = ['<details><summary>题解</summary>', '<details><summary>推导</summary>',
        '## 参考答案', '计算结果 $1+1=2$。', '</details>', '</details>', '## 总结'].join('\n\n');
      async function save(format) {
        await page.getByRole('button', { name: '导出', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: '导出文档' });
        await dialog.getByRole('radio', { name: format, exact: true }).check();
        if (format !== 'HTML') await dialog.getByLabel('清晰度').selectOption('1');
        if (format === 'PDF') {
          await dialog.getByRole('img', { name: '第 1 页排版' }).waitFor();
          assert.equal(await dialog.locator('.export-pages [role=status]').textContent(), '1 / 1');
        }
        const download = page.waitForEvent('download');
        await dialog.getByRole('button', { name: '导出 ' + format }).click();
        const bytes = await readDownload(await download);
        await dialog.waitFor({ state: 'hidden' });
        return bytes;
      }
      const reading = await openDocument(page, source);
      await reading.locator('summary').first().click();
      const png = await save('PNG');
      const jpg = await save('JPG');
      const pdf = await PDFDocument.load(await save('PDF'));
      assert.equal(pdf.getPageCount(), 1);
      assert.deepEqual(await reading.locator('details').evaluateAll(items => items.map(item => item.open)), [true, false]);
      const html = (await save('HTML')).toString();
      assert.equal(html.match(/<details>/gu)?.length, 2);
      await openDocument(page, source.replaceAll('<details>', '<details open>'));
      await reading.getByRole('heading', { name: '参考答案' }).waitFor();
      assert.ok(png.equals(await save('PNG')));
      assert.ok(jpg.equals(await save('JPG')));
      await openDocument(page, source.replace('1+1=2', '2+2=4'));
      await reading.getByRole('heading', { name: '总结' }).waitFor();
      assert.ok(!png.equals(await save('PNG')));
    } finally {
      await page.close();
    }
  });
} finally {
  await browser?.close();
  await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
}
