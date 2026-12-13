#!/usr/bin/env node
/**
 * Writes config/worker.local.json for your own Cloudflare account and prints the steps that remain.
 * Offline: it never calls Cloudflare, never reads a secret and never deploys. Deployment stays an explicit
 * operator action (see docs/deployment.md).
 */
import { readFile, writeFile, access } from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, dirname, basename } from 'node:path';
import { inspectConfig } from './doctor.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildConfig(template, options) {
  const config = structuredClone(template);
  config.name = options.name;
  const db = config.d1_databases[0];
  db.database_name = options.databaseName ?? options.name;
  if (options.databaseId) db.database_id = options.databaseId;
  config.workers_dev = Boolean(options.workersDev);
  // Namespace IDs are per Cloudflare account: two installations must not share counters.
  const first = randomInt(100000, 900000);
  config.ratelimits[0].namespace_id = String(first);
  config.ratelimits[1].namespace_id = String(first + 1);
  if (options.origin) config.vars.MEMORY_PUBLIC_ORIGIN = options.origin;
  if (options.githubOwnerId) config.vars.GITHUB_OWNER_ID = options.githubOwnerId;
  if (options.githubClientId) config.vars.GITHUB_CLIENT_ID = options.githubClientId;
  return config;
}

export function nextSteps(config, file) {
  const db = config.d1_databases[0].database_name, origin = config.vars.MEMORY_PUBLIC_ORIGIN;
  const unresolved = /example\.invalid/.test(origin) || /^0+-/.test(config.d1_databases[0].database_id);
  return [
    `1. Create the database (changes your Cloudflare account) and put its ID in ${file}:`,
    `     npx --no-install wrangler d1 create ${db}`,
    `2. Create a GitHub OAuth App for owner login. Callback URL, exactly:`,
    `     ${origin.replace(/\/$/, '')}/review/github/callback`,
    `   Put its public client ID and your numeric GitHub user ID in ${file}.`,
    `3. Store the client secret (interactive, never in a file):`,
    `     npx --no-install wrangler secret put GITHUB_CLIENT_SECRET --config ${file}`,
    `4. Apply the schema to the new, empty database:`,
    `     npx --no-install wrangler d1 migrations apply ${db} --remote --config ${file}`,
    `5. Check the file offline:`,
    `     npm run doctor -- --config ${file}`,
    `6. Set MEMORY_ENABLED to "true" in ${file}, review it, then deploy:`,
    `     npx --no-install wrangler deploy --config ${file}`,
    `7. Register a client and grant it the collection (docs/deployment.md, section 4).`,
    ...(unresolved ? ['', 'Placeholders remain until you finish steps 1 and 2; npm run doctor lists them.'] : [])
  ].join('\n');
}

async function main() {
  const { values } = parseArgs({ options: {
    name: { type: 'string' }, 'database-name': { type: 'string' }, 'database-id': { type: 'string' }, origin: { type: 'string' },
    'github-owner-id': { type: 'string' }, 'github-client-id': { type: 'string' }, 'workers-dev': { type: 'boolean' },
    out: { type: 'string', default: 'config/worker.local.json' }, force: { type: 'boolean' }
  } });
  if (!values.name || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(values.name)) throw new Error('usage: npm run init -- --name my-memory [--origin https://HOST] [--github-owner-id N] [--github-client-id ID] [--database-id UUID] [--workers-dev]');
  if (values['database-id'] && !UUID.test(values['database-id'])) throw new Error('--database-id must be the UUID printed by "wrangler d1 create"');
  if (values.origin) { const url = new URL(values.origin); if (url.protocol !== 'https:' || url.pathname !== '/') throw new Error('--origin must be an https origin without a path'); }
  // Resolve first: "config/../x.local.json" starts with "config/" but is not inside it.
  const target = resolve(root, values.out);
  if (dirname(target) !== resolve(root, 'config') || !/^[A-Za-z0-9._-]+\.local\.json$/.test(basename(target))) throw new Error('--out must be config/NAME.local.json (ignored by Git)');
  if (!values.force && await access(target).then(() => true, () => false)) throw new Error(`${values.out} exists; use --force to replace it`);
  const template = JSON.parse(await readFile(new URL('config/wrangler.example.json', pathToFileURL(root)), 'utf8'));
  const config = buildConfig(template, { name: values.name, databaseName: values['database-name'], databaseId: values['database-id'], origin: values.origin,
    githubOwnerId: values['github-owner-id'], githubClientId: values['github-client-id'], workersDev: values['workers-dev'] });
  await writeFile(target, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  const check = inspectConfig(config);
  console.log(`Wrote ${values.out}. Nothing was sent to Cloudflare.\n`);
  console.log(nextSteps(config, values.out));
  if (!check.ok) console.log(`\nOffline check now: ${check.errors.join(', ')}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
