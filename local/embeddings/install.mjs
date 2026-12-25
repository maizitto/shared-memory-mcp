/**
 * Download, check and unpack the files of the built-in model. Only the pinned names are ever written; a file takes
 * its final name after its size and SHA-256 matched, so two installs at once cannot spoil each other.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, rmSync, statSync } from 'node:fs';
import { chmod, mkdir, open, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { MANIFEST, defaultModelsDir, installedFiles, modelDirectory } from './manifest.mjs';

const MAX_REDIRECTS = 5;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;

export class InstallError extends Error {
  constructor(code, detail) { super(`${code}: ${detail}`); this.name = 'InstallError'; this.code = code; }
}

/** Existence and size only: cheap enough for every request. Contents are checked by the model process. */
export function filesPresent(modelsDir = defaultModelsDir(), manifest = MANIFEST) {
  const directory = modelDirectory(modelsDir, manifest);
  try {
    return installedFiles(manifest).every(({ name, bytes }) => {
      const info = statSync(join(directory, name));
      return info.isFile() && info.size === bytes;
    });
  } catch { return false; }
}

async function matches(path, { bytes, sha256 }) {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size !== bytes) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex') === sha256;
  } catch { return false; }
}

/** 'ready', 'missing' or 'invalid', reading every byte. */
export async function verifyFiles(modelsDir = defaultModelsDir(), manifest = MANIFEST) {
  const directory = modelDirectory(modelsDir, manifest);
  let state = 'ready';
  for (const file of installedFiles(manifest)) {
    const path = join(directory, file.name);
    try { await stat(path); }
    catch { return 'missing'; }
    if (!await matches(path, file)) state = 'invalid';
  }
  return state;
}

/** Redirects are followed by hand so that every hop is https. No header is added to the request. */
async function request(url, fetchImpl, signal) {
  let target = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (target.protocol !== 'https:') throw new InstallError('DOWNLOAD_INSECURE', `refused a ${target.protocol} address`);
    const response = await fetchImpl(target.href, { redirect: 'manual', signal });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!location) break;
    target = new URL(location, target);
  }
  throw new InstallError('DOWNLOAD_FAILED', `too many or broken redirects from ${new URL(url).host}`);
}

async function download({ url, bytes, sha256 }, path, { fetchImpl, stallMs, onBytes }) {
  const host = new URL(url).host;
  const stalled = new AbortController();
  let timer;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(), stallMs);
  };
  let handle;
  try {
    alive();
    const response = await request(url, fetchImpl, stalled.signal);
    if (!response.ok || !response.body) throw new InstallError('DOWNLOAD_FAILED', `${host} answered ${response.status}`);
    handle = await open(path, 'wx', 0o600);
    const hash = createHash('sha256');
    let received = 0;
    for await (const chunk of response.body) {
      alive();
      received += chunk.byteLength;
      if (received > bytes) throw new InstallError('DOWNLOAD_INVALID', `${host} sent more than the expected ${bytes} bytes`);
      hash.update(chunk);
      await handle.writeFile(chunk);
      onBytes(received);
    }
    if (received !== bytes) throw new InstallError('DOWNLOAD_INVALID', `${host} sent ${received} of ${bytes} bytes`);
    if (hash.digest('hex') !== sha256) throw new InstallError('DOWNLOAD_INVALID', `the file from ${host} does not match its pinned SHA-256`);
  } catch (error) {
    if (error instanceof InstallError) throw error;
    throw new InstallError('DOWNLOAD_FAILED', stalled.signal.aborted ? `${host} stopped answering` : `could not download from ${host} (${error?.cause?.code ?? error?.code ?? 'network error'})`);
  } finally {
    clearTimeout(timer);
    await handle?.close();
  }
}

/**
 * A minimal ustar reader. `wanted` maps exact entry names to their pinned size and hash; archive names are only
 * compared, never turned into paths. Anything but a regular file with exactly that name is skipped.
 */
export async function readTarEntries(chunks, wanted) {
  const found = new Map();
  let buffered = [], length = 0, total = 0;
  let entry = null, skip = 0;
  const take = size => {
    const all = buffered.length === 1 ? buffered[0] : Buffer.concat(buffered, length);
    buffered = all.length > size ? [all.subarray(size)] : [];
    length = all.length - size;
    return all.subarray(0, size);
  };
  const text = block => { const end = block.indexOf(0); return block.toString('utf8', 0, end < 0 ? block.length : end); };
  for await (const chunk of chunks) {
    total += chunk.length;
    if (total > MAX_UNPACKED_BYTES) throw new InstallError('DOWNLOAD_INVALID', 'the archive is too large');
    buffered.push(chunk);
    length += chunk.length;
    for (;;) {
      if (skip) {
        const part = Math.min(skip, length);
        take(part);
        skip -= part;
        if (skip) break;
      }
      if (entry) {
        if (length < entry.padded) break;
        found.set(entry.name, Buffer.from(take(entry.padded).subarray(0, entry.size)));
        entry = null;
        continue;
      }
      if (length < 512) break;
      const header = take(512);
      if (header.every(byte => byte === 0)) continue;
      const octal = header.toString('latin1', 124, 136).replace(/[\0 ]+$/, '').trim();
      if (!/^[0-7]+$/.test(octal)) throw new InstallError('DOWNLOAD_INVALID', 'the archive has an unreadable header');
      const size = parseInt(octal, 8), padded = Math.ceil(size / 512) * 512;
      const prefix = text(header.subarray(345, 500)), name = (prefix ? prefix + '/' : '') + text(header.subarray(0, 100));
      const regular = header[156] === 0x30 || header[156] === 0;
      const file = regular && wanted.get(name);
      if (file && !found.has(name)) {
        if (size !== file.bytes) throw new InstallError('DOWNLOAD_INVALID', `${name} has an unexpected size`);
        entry = { name, size, padded };
      } else skip = padded;
    }
  }
  if (found.size !== wanted.size) throw new InstallError('DOWNLOAD_INVALID', 'a file is missing from the archive');
  return found;
}

async function unpack(archive, extract) {
  const wanted = new Map(extract.map(file => [file.member, file]));
  let entries;
  try { await pipeline(createReadStream(archive), createGunzip(), async source => { entries = await readTarEntries(source, wanted); }); }
  catch (error) {
    if (error instanceof InstallError) throw error;
    throw new InstallError('DOWNLOAD_INVALID', 'the archive could not be unpacked');
  }
  return extract.map(file => {
    const data = entries.get(file.member);
    if (createHash('sha256').update(data).digest('hex') !== file.sha256) throw new InstallError('DOWNLOAD_INVALID', `${file.name} does not match its pinned SHA-256`);
    return { file, data };
  });
}

/**
 * Put the manifest's files in place, downloading only what is not already there and valid.
 * `onProgress({ url, received, bytes })` follows each download. Returns the number of files downloaded.
 */
export async function installModel({ modelsDir = defaultModelsDir(), manifest = MANIFEST, fetchImpl = fetch, stallMs = 60_000, onProgress = () => {} } = {}) {
  const directory = modelDirectory(modelsDir, manifest);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const path of [modelsDir, directory]) await chmod(path, 0o700).catch(() => {});
  const temporary = new Set();
  const temp = () => { const path = join(directory, `.partial-${process.pid}-${randomUUID()}`); temporary.add(path); return path; };
  // Ctrl-C skips the finally below.
  const onSignal = signal => {
    for (const path of temporary) rmSync(path, { force: true });
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let downloads = 0;
  try {
    for (const item of manifest.downloads) {
      const outputs = item.extract ?? [item];
      const valid = await Promise.all(outputs.map(file => matches(join(directory, file.name), file)));
      if (valid.every(Boolean)) continue;
      const received = temp();
      await download(item, received, { fetchImpl, stallMs, onBytes: n => onProgress({ url: item.url, received: n, bytes: item.bytes }) });
      downloads++;
      if (!item.extract) await rename(received, join(directory, item.name));
      else {
        for (const { file, data } of await unpack(received, item.extract)) {
          const path = temp();
          const handle = await open(path, 'wx', 0o600);
          try { await handle.writeFile(data); } finally { await handle.close(); }
          await rename(path, join(directory, file.name));
        }
      }
    }
    return { directory, downloads };
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    for (const path of temporary) await rm(path, { force: true }).catch(() => {});
  }
}

/** Remove the manifest's files and leftover partial downloads, then the folder if nothing else is in it. */
export async function deleteModelFiles(modelsDir = defaultModelsDir(), manifest = MANIFEST) {
  const directory = modelDirectory(modelsDir, manifest);
  for (const { name } of installedFiles(manifest)) await rm(join(directory, name), { force: true });
  for (const name of await readdir(directory).catch(() => [])) {
    if (name.startsWith('.partial-')) await rm(join(directory, name), { force: true });
  }
  await rmdir(directory).catch(() => {});
}
