import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { PLUGIN_API_VERSION } from '../../src/core/plugins/contracts.ts';
import { validateMascotAtlas, validateThemeMascot } from '../../src/core/plugins/mascot-package.ts';
import { MAX_PLUGIN_PACKAGE_BYTES, readPluginPackage } from '../../src/core/plugins/plugin-package.ts';
import { PluginRegistry } from '../../src/core/plugins/registry.ts';
import { createThemeModule, readThemePlugin, validateThemePlugin } from '../../src/core/plugins/theme-package.ts';
import { PluginValidationError } from '../../src/core/plugins/validation.ts';

const manifest = {
  schemaVersion: 1, id: 'org.example.whale-study', name: '鲸蓝书房', version: '1.0.0',
  hostApi: '^1.2.0', kind: 'theme', entry: 'theme.json', contributes: ['theme:whale-study'],
  permissions: [], dependencies: {},
};
const model = {
  schemaVersion: 1,
  width: 8, height: 8,
  atlasWidth: 8, atlasHeight: 8,
  headPivot: [4, 4],
  layers: [
    { id: 'body', source: [0, 0, 8, 8], position: [0, 0] },
    { id: 'pupil-left', source: [2, 2, 1, 1], position: [2, 2] },
    { id: 'pupil-right', source: [2, 2, 1, 1], position: [5, 2] },
  ],
};
// Real 8×8 transparent lossless and extended lossy WebP frames.
const lossless = Buffer.from('UklGRiYAAABXRUJQVlA4TBkAAAAvB8ABEA8wWuMx8PMf8FCQtgGLshPR/+AAAA==', 'base64');
const lossy = Buffer.from('UklGRmgAAABXRUJQVlA4WAoAAAAQAAAABwAABwAAQUxQSBEAAAABDzD/ERFCQdoGLMpORP+DAwBWUDggMAAAALABAJ0BKggACAACgEIlsAJ0ugAEZoAA/u0HL/wQYftcUrBy9qfGX/sWctgZOgAAAA==', 'base64');
const json = (value: unknown) => strToU8(JSON.stringify(value));
const baseEntries = {
  'manifest.json': json(manifest),
  'theme.json': json({ schemaVersion: 1, tokens: { surface: '#f9fbff' } }),
};

function themeArchive(overrides: Record<string, Uint8Array> = {}) {
  return zipSync({ ...baseEntries, 'mascot.json': json(model), 'mascot.webp': lossless, ...overrides });
}

test('mascot theme package is declarative and its metadata and raster bytes can be persisted separately', () => {
  assert.equal(PLUGIN_API_VERSION, '1.2.0');
  const item = readPluginPackage(themeArchive());
  assert.ok('theme' in item);
  assert.deepEqual(item.mascot, model);
  assert.equal(item.theme.tokens.surface, '#f9fbff');
  assert.deepEqual(item.mascotAtlas, new Uint8Array(lossless));
  const { mascotAtlas, ...metadata } = item;
  const restored = validateThemePlugin(JSON.parse(JSON.stringify(metadata)));
  assert.deepEqual(restored.mascot, model);
  assert.equal(restored.mascotAtlas, undefined);
  assert.doesNotThrow(() => createThemeModule(restored));
});

test('mascot files require a matched pair, an appropriate host API, and a theme package', () => {
  assert.throws(() => readThemePlugin(zipSync({ ...baseEntries, 'mascot.json': json(model) })), PluginValidationError);
  assert.throws(() => readThemePlugin(zipSync({ ...baseEntries, 'mascot.webp': lossless })), PluginValidationError);
  assert.throws(() => readThemePlugin(themeArchive({ 'manifest.json': json({ ...manifest, hostApi: '^1.1.0' }) })), PluginValidationError);
  assert.throws(() => readThemePlugin(themeArchive({ 'assets/mascot.webp': lossless })), PluginValidationError);
  assert.throws(() => readPluginPackage(zipSync({
    'manifest.json': json({ ...manifest, kind: 'command', entry: 'plugin.js' }),
    'plugin.js': strToU8('function run() {}'),
    'mascot.json': json(model),
    'mascot.webp': lossless,
  })), PluginValidationError);
  assert.throws(() => readThemePlugin(themeArchive({ 'mascot.webp': new Uint8Array(MAX_PLUGIN_PACKAGE_BYTES + 1) })),
    PluginValidationError);
  const legacy = readThemePlugin(zipSync({
    ...baseEntries, 'manifest.json': json({ ...manifest, hostApi: '1.1.0' }), 'preview.png': new Uint8Array([0]),
  }));
  assert.equal(legacy.mascot, undefined);
  assert.equal(new PluginRegistry().activate(createThemeModule(legacy)), true);
  const legacyCommand = readPluginPackage(zipSync({
    'manifest.json': json({ ...manifest, hostApi: '1.1.0', kind: 'command', entry: 'plugin.js', contributes: [manifest.id] }),
    'plugin.js': strToU8('function run() { return {message: "ok"}; }'),
  }));
  assert.ok('source' in legacyCommand);
});

test('mascot metadata rejects foreign fields, invalid layer identities and off-canvas geometry', () => {
  const layers = model.layers;
  for (const malformed of [
    { ...model, source: 'https://example.invalid/atlas.webp' },
    { ...model, atlasWidth: 2049 },
    { ...model, headPivot: [4, -1] },
    { ...model, layers: [...layers, layers[1]] },
    { ...model, layers: [...layers.slice(0, 2), { ...layers[2], id: 'foreign-layer' }] },
    { ...model, layers: [...layers.slice(0, 2), { ...layers[2], source: [8, 2, 1, 1] }] },
    { ...model, layers: [...layers.slice(0, 2), { ...layers[2], position: [8, 2] }] },
  ]) {
    assert.throws(() => validateThemeMascot(malformed), PluginValidationError);
  }
});

test('atlas validation checks RIFF boundaries and actual static WebP frame dimensions', () => {
  const validated = validateThemeMascot(model);
  assert.equal(validateMascotAtlas(lossless, validated).byteLength, lossless.byteLength);
  assert.equal(validateMascotAtlas(lossy, validated).byteLength, lossy.byteLength);

  const animated = Uint8Array.from(lossy);
  animated[20] |= 0x02;
  const frameMismatch = Uint8Array.from(lossless);
  frameMismatch[21] += 1;
  const canvasMismatch = Uint8Array.from(lossy);
  canvasMismatch[24] += 1;
  const badLength = Uint8Array.from(lossless);
  badLength[16] += 128;
  for (const bytes of [animated, frameMismatch, canvasMismatch, badLength,
    lossless.subarray(0, lossless.length - 1), strToU8('foreign file bytes')]) {
    assert.throws(() => validateMascotAtlas(bytes, validated), PluginValidationError);
  }
});
