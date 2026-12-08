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
} finally {
  await browser?.close();
  await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
}
