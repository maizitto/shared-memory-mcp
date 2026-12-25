/** Download, verification and unpacking of the built-in model, with a fictional manifest and no network. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InstallError, deleteModelFiles, filesPresent, installModel, readTarEntries, verifyFiles } from '../../local/embeddings/install.mjs';
import { MANIFEST, installedFiles, modelDirectory } from '../../local/embeddings/manifest.mjs';
import { fakeRelease, tar } from './embeddings-testkit.mjs';

let modelsDir, release, folder;
beforeEach(async () => {
  modelsDir = await mkdtemp(join(tmpdir(), 'embeddings-install-'));
  release = fakeRelease();
  folder = modelDirectory(modelsDir, release.manifest);
});
afterEach(() => rm(modelsDir, { recursive: true, force: true }));

const install = (extra = {}) => installModel({ modelsDir, manifest: release.manifest, fetchImpl: release.fetchImpl, ...extra });
const listed = async () => (await readdir(folder)).sort();

test('the pinned manifest names only https addresses and five kept files', () => {
  assert.ok(MANIFEST.downloads.every(item => item.url.startsWith('https://') && /^[0-9a-f]{64}$/.test(item.sha256)));
  assert.deepEqual(installedFiles().map(f => f.name), ['ort.wasm.bundle.min.mjs', 'ort-wasm-simd-threaded.wasm', 'tokenizers.min.mjs', 'model.onnx', 'tokenizer.json']);
  assert.ok(MANIFEST.fingerprint.length <= 100);
});

test('installs, keeps private files, adds no header, and does not download valid files again', async () => {
  assert.equal(await verifyFiles(modelsDir, release.manifest), 'missing');
  assert.equal((await install()).downloads, 3);
  assert.deepEqual(await listed(), ['code.mjs', 'model.bin', 'words.json']);
  assert.equal(await verifyFiles(modelsDir, release.manifest), 'ready');
  assert.ok(release.requests.every(r => r.init.redirect === 'manual' && !('headers' in r.init)));
  if (process.platform !== 'win32') {
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    assert.equal((await stat(join(folder, 'model.bin'))).mode & 0o777, 0o600);
  }
  release.requests.length = 0;
  assert.equal((await install()).downloads, 0);
  assert.equal(release.requests.length, 0);
  await writeFile(join(folder, 'model.bin'), Buffer.alloc(3000, 8));
  assert.equal(filesPresent(modelsDir, release.manifest), true);
  assert.equal(await verifyFiles(modelsDir, release.manifest), 'invalid');
  assert.equal((await install()).downloads, 1);
  assert.equal(await verifyFiles(modelsDir, release.manifest), 'ready');
});

for (const [name, response, code] of [
  ['wrong hash', () => new Response(Buffer.alloc(3000, 1)), 'DOWNLOAD_INVALID'],
  ['oversize', () => new Response(Buffer.alloc(9000, 7)), 'DOWNLOAD_INVALID'],
  ['truncated', () => new Response(Buffer.alloc(100, 7)), 'DOWNLOAD_INVALID'],
  ['HTTP error', () => new Response('no', { status: 500 }), 'DOWNLOAD_FAILED'],
  ['redirect to http', () => new Response(null, { status: 302, headers: { location: 'http://hub.invalid/model.bin' } }), 'DOWNLOAD_INSECURE'],
  ['redirect loop', () => new Response(null, { status: 302, headers: { location: '/model.bin' } }), 'DOWNLOAD_FAILED'],
  ['broken stream', () => new Response(new ReadableStream({ pull(c) { c.error(new Error('reset')); } })), 'DOWNLOAD_FAILED']
]) {
  test(`${name}: refused, and no partial file is left`, async () => {
    const fetchImpl = async (url, init) => url === 'https://hub.invalid/model.bin' ? response() : release.fetchImpl(url, init);
    await assert.rejects(install({ fetchImpl }), error => error instanceof InstallError && error.code === code);
    assert.deepEqual(await listed(), ['code.mjs'], 'only what was verified remains');
    assert.equal(filesPresent(modelsDir, release.manifest), false);
  });
}

test('a stalled download gives up', async () => {
  const fetchImpl = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await assert.rejects(install({ fetchImpl, stallMs: 20 }), /stopped answering/);
});

test('an https redirect is followed, including a relative one', async () => {
  const fetchImpl = async (url, init) => {
    if (url === 'https://hub.invalid/model.bin') return new Response(null, { status: 307, headers: { location: '/moved' } });
    if (url === 'https://hub.invalid/moved') return release.fetchImpl('https://hub.invalid/model.bin', init);
    return release.fetchImpl(url, init);
  };
  await install({ fetchImpl });
  assert.equal(await verifyFiles(modelsDir, release.manifest), 'ready');
});

test('two installs at once leave valid files and nothing else', async () => {
  await Promise.all([install(), install(), install()]);
  assert.deepEqual(await listed(), ['code.mjs', 'model.bin', 'words.json']);
  assert.equal(await verifyFiles(modelsDir, release.manifest), 'ready');
});

async function* pieces(buffer, size) {
  for (let i = 0; i < buffer.length; i += size) yield buffer.subarray(i, i + size);
}

test('the archive reader takes only regular files with exactly the listed names', async () => {
  const good = Buffer.from('good'), bad = Buffer.from('evil');
  const wanted = new Map([['package/dist/code.mjs', { bytes: 4 }]]);
  const archive = tar([
    { name: '../../package/dist/code.mjs', data: bad }, { name: '/package/dist/code.mjs', data: bad }, { name: 'code.mjs', data: bad },
    { name: 'package/dist/code.mjs', type: '2' }, { name: 'package/dist/code.mjs', type: '5' }, { name: 'PaxHeader', type: 'x', data: Buffer.alloc(700, 1) },
    { name: 'dist/code.mjs', prefix: 'package', data: good }, { name: 'package/dist/code.mjs', data: bad }
  ]);
  for (const size of [1, 511, 4096]) {
    const found = await readTarEntries(pieces(archive, size), wanted);
    assert.deepEqual([...found.keys()], ['package/dist/code.mjs']);
    assert.equal(found.get('package/dist/code.mjs').toString(), 'good');
  }
  await assert.rejects(readTarEntries(pieces(tar([{ name: '../x', data: bad }]), 512), wanted), /missing from the archive/);
  await assert.rejects(readTarEntries(pieces(tar([{ name: 'package/dist/code.mjs', data: Buffer.alloc(9) }]), 512), wanted), /unexpected size/);
  await assert.rejects(readTarEntries(pieces(Buffer.alloc(512, 65), 512), wanted), /unreadable header/);
});

test('deleting removes the listed files and partial downloads, and keeps a folder holding anything else', async () => {
  await install();
  // A partial download whose program has ended.
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  await writeFile(join(folder, `.partial-${dead}-00000000-0000-4000-8000-000000000000`), 'x');
  await writeFile(join(folder, 'mine.txt'), 'keep');
  await deleteModelFiles(modelsDir, release.manifest);
  assert.deepEqual(await listed(), ['mine.txt']);
  assert.equal(await readFile(join(folder, 'mine.txt'), 'utf8'), 'keep');
  await rm(join(folder, 'mine.txt'));
  await deleteModelFiles(modelsDir, release.manifest);
  await assert.rejects(stat(folder), { code: 'ENOENT' });
});
