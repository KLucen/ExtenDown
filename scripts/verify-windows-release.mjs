import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/u.test(version ?? '')) throw new Error('Expected a stable release version.');
const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));
if (config.version !== version) throw new Error('The release tag does not match the application version.');

const directory = 'src-tauri/target/optional-components/available';
const inventory = JSON.parse(await readFile('dist/optional-assets.json', 'utf8'));
const expected = new Map();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
for (const [path, { sha256: hash }] of Object.entries(inventory.assets)) {
  if (!/^assets\/[\w.-]+$/u.test(path)) throw new Error('Invalid component path in the build inventory.');
  const name = path.slice('assets/'.length) + '.gz';
  const bytes = await readFile(join(directory, name));
  if (sha256(gunzipSync(bytes)) !== hash) throw new Error(`Component hash mismatch: ${name}`);
  expected.set(name, `sha256:${sha256(bytes)}`);
}
const files = await readdir(directory);
if (!expected.size || files.length !== expected.size || files.some(name => !expected.has(name))) {
  throw new Error('Component output differs from the embedded inventory.');
}

if (!process.argv.includes('--local')) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'ExtenDown-release' };
  if (process.env.GH_TOKEN) headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/KLucen/ExtendownPlugin/releases/tags/v${version}`, {
    headers, signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Official component Release request returned HTTP ${response.status}.`);
  const release = await response.json();
  if (release.draft || release.assets.length !== expected.size) {
    throw new Error('Publish the complete, matching component Release before publishing the installer.');
  }
  for (const asset of release.assets) {
    if (asset.state !== 'uploaded' || expected.get(asset.name) !== asset.digest) {
      throw new Error(`Public component differs from this build: ${asset.name}`);
    }
  }
}
console.log(`Verified ExtenDown ${version} and ${expected.size} optional assets.`);
