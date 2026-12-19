import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const isolated = await mkdtemp(join(tmpdir(), 'memory-build-'));
const isolatedHome = join(isolated, 'home');
const isolatedTemp = join(isolated, 'tmp');
const isolatedConfig = join(isolated, 'config');
const isolatedCache = join(isolated, 'cache');
const isolatedWranglerCache = join(isolatedCache, 'wrangler');
try {
  await Promise.all([isolatedHome, isolatedTemp, isolatedConfig, isolatedCache, isolatedWranglerCache]
    .map(dir => mkdir(dir, { recursive: true })));
  const child = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
    '--config', 'config/wrangler.example.json', '--outdir', join(root, '.artifacts/build')], {
    cwd: root, stdio: 'inherit', env: {
      PATH: process.env.PATH, LANG: process.env.LANG ?? 'en_US.UTF-8',
      HOME: isolatedHome, USERPROFILE: isolatedHome,
      TMPDIR: isolatedTemp, TMP: isolatedTemp, TEMP: isolatedTemp,
      XDG_CONFIG_HOME: isolatedConfig, XDG_CACHE_HOME: isolatedCache,
      WRANGLER_CACHE_DIR: isolatedWranglerCache,
      WRANGLER_SEND_METRICS: 'false',
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false'
    }
  });
  process.exitCode = await new Promise(resolve => {
    child.on('error', () => resolve(1)); child.on('exit', code => resolve(code ?? 1));
  });
} finally { await rm(isolated, { recursive: true, force: true }); }
