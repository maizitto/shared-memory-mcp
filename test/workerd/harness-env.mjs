/** Test-only private environment for local wrangler dev / Miniflare under a suite temp directory. */
import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const PRIVATE_MODE = 0o700;

export async function createWranglerHarnessEnv(directory) {
  const home = join(directory, 'home');
  const tmp = join(directory, 'tmp');
  const config = join(directory, 'config');
  const cache = join(directory, 'cache');
  const wranglerCache = join(cache, 'wrangler');
  await chmod(directory, PRIVATE_MODE);
  for (const dir of [home, tmp, config, cache, wranglerCache]) {
    await mkdir(dir, { recursive: true, mode: PRIVATE_MODE });
    await chmod(dir, PRIVATE_MODE);
  }
  return {
    PATH: process.env.PATH,
    LANG: 'en_US.UTF-8',
    WRANGLER_SEND_METRICS: 'false',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    WRANGLER_CACHE_DIR: wranglerCache
  };
}
