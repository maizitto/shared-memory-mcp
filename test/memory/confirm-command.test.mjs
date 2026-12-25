/** Terminal `set --expires`, `confirm`, and `doctor` stale hint tests using real PTYs. Fictional data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { getFact } from '../../src/memory/ledger.mjs';
import { runDoctor, doctorText } from '../../local/living.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const owner = ownerPrincipal({ collections: ['shared'] });
const hasPython = (() => {
  if (process.platform === 'win32') return false;
  const probe = spawnSync('python3', ['-c', 'import pty; print("ok")'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.trim() === 'ok';
})();

const futureDate = (days = 365) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const pastDate = (days = 400) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

const PTY_SCRIPT = String.raw`
import json, os, pty, select, subprocess, sys, time
prompt_needle = sys.argv[1].encode('utf-8') if sys.argv[1] else b''
reply_hex = sys.argv[2]
args = sys.argv[3:]
master, slave = pty.openpty()
proc = subprocess.Popen(args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''
def drain(wait=0.0):
    global out
    end = time.time() + wait
    while True:
        timeout = max(0.0, min(0.1, end - time.time()))
        r, _, _ = select.select([master], [], [], timeout)
        if not r:
            if time.time() >= end: break
            continue
        try: chunk = os.read(master, 4096)
        except OSError: break
        if not chunk: break
        out += chunk
def wait_for(needle, timeout=10):
    global out
    end = time.time() + timeout
    while needle not in out and time.time() < end:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try: chunk = os.read(master, 4096)
            except OSError: break
            if not chunk: break
            out += chunk
    return needle in out
if prompt_needle:
    matched = wait_for(prompt_needle)
    if matched and reply_hex:
        os.write(master, bytes.fromhex(reply_hex))
drain(0.3)
try: status = proc.wait(timeout=10)
except subprocess.TimeoutExpired:
    proc.kill(); status = 'timeout'
drain(0.2)
print(json.dumps({'status': status, 'output': out.decode('utf-8', 'replace')}))
`;

async function withTempEnv(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'sm-confirm-cli-'));
  const dbPath = join(dir, 'memory.db');
  const keysDir = join(dir, 'keys');
  const env = { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home') };
  const ptyRun = (args, { waitFor = '', reply = '' } = {}) => {
    const replyHex = Buffer.from(reply, 'utf8').toString('hex');
    const result = spawnSync('python3', ['-c', PTY_SCRIPT, waitFor, replyHex, process.execPath, CLI, '--db', dbPath, '--keys-dir', keysDir, ...args], {
      cwd: dir, encoding: 'utf8', env, timeout: 30000
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const cliRun = args => spawnSync(process.execPath, ['--experimental-sqlite', CLI, '--db', dbPath, '--keys-dir', keysDir, ...args], {
    cwd: dir, encoding: 'utf8', env, timeout: 30000
  });
  try { await fn({ dir, dbPath, keysDir, env, ptyRun, cliRun }); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function ageFact(dbPath, id, { observed_at = pastDate(400) + 'T00:00:00.000Z', valid_from = pastDate(400) + 'T00:00:00.000Z' } = {}) {
  const db = await openLocalDb(dbPath);
  try {
    const row = await db.prepare('SELECT version, payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? ORDER BY version DESC LIMIT 1')
      .bind(owner.owner_id, 'shared', id).first();
    const payload = JSON.parse(row.payload_json);
    payload.observed_at = observed_at;
    payload.valid_from = valid_from;
    await db.prepare('UPDATE memory_versions SET payload_json=?, recorded_at_ms=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?')
      .bind(JSON.stringify(payload), Date.now() - 400 * 86400000, owner.owner_id, 'shared', id, row.version).run();
  } finally { db.close(); }
}

async function snapshot(dbPath) {
  const db = await openLocalDb(dbPath);
  try {
    const out = {};
    for (const t of ['memory_facts', 'memory_versions', 'memory_proposals', 'memory_approvals', 'memory_receipts']) {
      out[t] = (await db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;
    }
    return JSON.stringify(out);
  } finally { db.close(); }
}

test('without an interactive terminal, both set and confirm refuse with exit 2', async () => {
  await withTempEnv(async ({ dbPath, cliRun }) => {
    const db = await openLocalDb(dbPath);
    try { await setFactDirect(db, { collection: 'shared', fact_id: 'tty.req', content: 'Needs TTY.', source: 'fixture' }, owner); }
    finally { db.close(); }

    const before = await snapshot(dbPath);
    const setRes = cliRun(['set', 'tty.req', 'Updated text.']);
    assert.equal(setRes.status, 2);
    assert.match(setRes.stderr, /needs an interactive terminal/);

    const confirmRes = cliRun(['confirm', 'tty.req']);
    assert.equal(confirmRes.status, 2);
    assert.match(confirmRes.stderr, /needs an interactive terminal/);
    assert.equal(await snapshot(dbPath), before);
  });
});

test('set keeps future expiry, reports dropped past expiry, supports --expires <date|never>, and refuses invalid dates', { skip: !hasPython }, async () => {
  await withTempEnv(async ({ dbPath, ptyRun }) => {
    const future = futureDate(300);
    const later = futureDate(600);
    const past = pastDate(15);

    // Create with --expires <date>
    const create = ptyRun(['set', 'exp.cli', 'Aurora release freeze.', '--expires', future]);
    assert.equal(create.status, 0, create.output);
    assert.match(create.output, /saved exp\.cli \(v1, collection shared\)/);
    assert.match(create.output, new RegExp(`expires ${future}`));

    // Update without --expires keeps future expiry and prints it
    const keep = ptyRun(['set', 'exp.cli', 'Aurora release freeze updated.']);
    assert.equal(keep.status, 0, keep.output);
    assert.match(keep.output, /saved exp\.cli \(v2, collection shared\)/);
    assert.match(keep.output, new RegExp(`expires ${future}`));

    // Update with explicit new --expires date
    const extend = ptyRun(['set', 'exp.cli', 'Aurora release freeze extended.', '--expires', later]);
    assert.equal(extend.status, 0, extend.output);
    assert.match(extend.output, /saved exp\.cli \(v3, collection shared\)/);
    assert.match(extend.output, new RegExp(`expires ${later}`));

    // Update with --expires never removes expiry without saying "already past"
    const clear = ptyRun(['set', 'exp.cli', 'Aurora permanent rule.', '--expires', 'never']);
    assert.equal(clear.status, 0, clear.output);
    assert.match(clear.output, /saved exp\.cli \(v4, collection shared\)/);
    assert.doesNotMatch(clear.output, /expires |already past/);

    // Invalid date writes nothing and prints INVALID_TIME hint
    const beforeBadTime = await snapshot(dbPath);
    const badTime = ptyRun(['set', 'exp.cli', 'Should not save.', '--expires', 'not-a-date']);
    assert.equal(badTime.status, 1, badTime.output);
    assert.match(badTime.output, /INVALID_TIME: Use ISO 8601/);
    assert.equal(await snapshot(dbPath), beforeBadTime);

    // Expiry before valid_from (today) writes nothing and prints INVALID_VALIDITY hint
    const badValid = ptyRun(['set', 'exp.cli', 'Should not save.', '--expires', past]);
    assert.equal(badValid.status, 1, badValid.output);
    assert.match(badValid.output, /INVALID_VALIDITY: expires_at must be later than valid_from/);
    assert.equal(await snapshot(dbPath), beforeBadTime);

    // Past expiry on existing fact is not kept and says so
    const db = await openLocalDb(dbPath);
    try {
      await setFactDirect(db, {
        collection: 'shared', fact_id: 'exp.old', content: 'Temporary rule.',
        valid_from: pastDate(200) + 'T00:00:00.000Z', observed_at: pastDate(200) + 'T00:00:00.000Z',
        expires_at: past + 'T00:00:00.000Z'
      }, owner);
    } finally { db.close(); }

    const revive = ptyRun(['set', 'exp.old', 'Renewed permanent rule.']);
    assert.equal(revive.status, 0, revive.output);
    assert.match(revive.output, /saved exp\.old \(v2, collection shared\)/);
    assert.match(revive.output, new RegExp(`the previous expiry \\(${past}\\) was not kept: it is already past`));
  });
});

test('confirm handles n, Ctrl-D, Ctrl-C, y, same-day repeat, expired fact, and concurrent VERSION_CONFLICT', { skip: !hasPython }, async () => {
  await withTempEnv(async ({ dbPath, ptyRun }) => {
    const future = futureDate(250);
    const oldDay = pastDate(400);
    const past = pastDate(10);

    const db = await openLocalDb(dbPath);
    try {
      await setFactDirect(db, {
        collection: 'shared', fact_id: 'note.stale', content: 'Aurora uses pnpm.', source: 'handbook',
        valid_from: oldDay + 'T00:00:00.000Z', observed_at: oldDay + 'T00:00:00.000Z', expires_at: future + 'T00:00:00.000Z'
      }, owner);
      await setFactDirect(db, {
        collection: 'shared', fact_id: 'note.expired', content: 'Expired fixture.', source: 'handbook',
        valid_from: oldDay + 'T00:00:00.000Z', observed_at: oldDay + 'T00:00:00.000Z', expires_at: past + 'T00:00:00.000Z'
      }, owner);
    } finally { db.close(); }
    await ageFact(dbPath, 'note.stale');

    const before = await snapshot(dbPath);

    // n saves nothing and displays all required fields
    const declined = ptyRun(['confirm', 'note.stale'], { waitFor: 'Still true? [y]es, [n]o > ', reply: 'n\r' });
    assert.equal(declined.status, 0, declined.output);
    assert.match(declined.output, /note\.stale \(v1, collection shared\)/);
    assert.match(declined.output, /source: handbook/);
    assert.match(declined.output, new RegExp(`last confirmed: ${oldDay}`));
    assert.match(declined.output, new RegExp(`expires: ${future}`));
    assert.match(declined.output, /Aurora uses pnpm\./);
    assert.match(declined.output, /Nothing saved\./);
    assert.equal(await snapshot(dbPath), before);

    // Ctrl-D saves nothing and shows no stack trace
    const eof = ptyRun(['confirm', 'note.stale'], { waitFor: 'Still true? [y]es, [n]o > ', reply: '\x04' });
    assert.equal(eof.status, 0, eof.output);
    assert.doesNotMatch(eof.output, /Error:|at \w+ \(/);
    assert.equal(await snapshot(dbPath), before);

    // Ctrl-C saves nothing and shows no stack trace
    const sigint = ptyRun(['confirm', 'note.stale'], { waitFor: 'Still true? [y]es, [n]o > ', reply: '\x03' });
    assert.equal(sigint.status, 0, sigint.output);
    assert.doesNotMatch(sigint.output, /Error:|at \w+ \(/);
    assert.equal(await snapshot(dbPath), before);

    // y saves v2 and keeps expiry
    const confirmed = ptyRun(['confirm', 'note.stale'], { waitFor: 'Still true? [y]es, [n]o > ', reply: 'y\r' });
    assert.equal(confirmed.status, 0, confirmed.output);
    assert.match(confirmed.output, /confirmed note\.stale \(v2, collection shared\)/);

    const checkDb = await openLocalDb(dbPath);
    try {
      const fact = await getFact(checkDb, owner, { collection: 'shared', id: 'note.stale' });
      assert.equal(fact.version, 2);
      assert.equal(fact.expires_at, future + 'T00:00:00.000Z');
      assert.equal(fact.observed_at.slice(0, 10), new Date().toISOString().slice(0, 10));
    } finally { checkDb.close(); }

    // Confirming again on the same day writes nothing
    const afterFirst = await snapshot(dbPath);
    const repeat = ptyRun(['confirm', 'note.stale'], { waitFor: 'Still true? [y]es, [n]o > ', reply: 'y\r' });
    assert.equal(repeat.status, 0, repeat.output);
    assert.match(repeat.output, /already confirmed today, nothing saved/);
    assert.equal(await snapshot(dbPath), afterFirst);

    // Expired fact refuses with NOT_CURRENT and points to set --expires
    const expired = ptyRun(['confirm', 'note.expired']);
    assert.equal(expired.status, 1, expired.output);
    assert.match(expired.output, /NOT_CURRENT: .*expired or not yet valid/);
    assert.match(expired.output, /set note\.expired <text> --expires <date>/);
    assert.equal(await snapshot(dbPath), afterFirst);
  });
});

test('confirm passes displayed version as expected_version and refuses concurrent edits with VERSION_CONFLICT', { skip: !hasPython }, async () => {
  await withTempEnv(async ({ dbPath, keysDir, env }) => {
    const db = await openLocalDb(dbPath);
    try {
      await setFactDirect(db, {
        collection: 'shared', fact_id: 'race.cli', content: 'Original text.', source: 'fixture',
        valid_from: pastDate(400) + 'T00:00:00.000Z', observed_at: pastDate(400) + 'T00:00:00.000Z'
      }, owner);
    } finally { db.close(); }
    await ageFact(dbPath, 'race.cli');

    const driver = String.raw`
import json, os, pty, select, subprocess, sys, time
node_bin, cli_bin, db_path, keys_dir, update_code = sys.argv[1:6]
master, slave = pty.openpty()
proc = subprocess.Popen([node_bin, cli_bin, '--db', db_path, '--keys-dir', keys_dir, 'confirm', 'race.cli'], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''
end = time.time() + 10
while b'Still true? [y]es, [n]o > ' not in out and time.time() < end:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try: chunk = os.read(master, 4096)
        except OSError: break
        if not chunk: break
        out += chunk
assert b'Still true? [y]es, [n]o > ' in out, out
edit = subprocess.run([node_bin, '--experimental-sqlite', '--input-type=module', '-e', update_code], check=True)
os.write(master, b'y\r')
wait_end = time.time() + 10
while time.time() < wait_end and proc.poll() is None:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try: chunk = os.read(master, 4096)
        except OSError: break
        if not chunk: break
        out += chunk
try: status = proc.wait(timeout=10)
except subprocess.TimeoutExpired:
    proc.kill(); status = 'timeout'
while True:
    r, _, _ = select.select([master], [], [], 0.1)
    if not r: break
    try: chunk = os.read(master, 4096)
    except OSError: break
    if not chunk: break
    out += chunk
print(json.dumps({'status': status, 'output': out.decode('utf-8', 'replace')}))
`;
    const reviewUrl = new URL('../../local/review.mjs', import.meta.url).href;
    const dbUrl = new URL('../../local/db.mjs', import.meta.url).href;
    const rtUrl = new URL('../../local/runtime.mjs', import.meta.url).href;
    const updateCode = `
      import { openLocalDb } from ${JSON.stringify(dbUrl)};
      import { setFactDirect } from ${JSON.stringify(reviewUrl)};
      import { ownerPrincipal } from ${JSON.stringify(rtUrl)};
      const db = await openLocalDb(${JSON.stringify(dbPath)});
      await setFactDirect(db, { collection: 'shared', fact_id: 'race.cli', content: 'Updated concurrently.' }, ownerPrincipal({ collections: ['shared'] }));
      db.close();
    `;
    const res = spawnSync('python3', ['-c', driver, process.execPath, CLI, dbPath, keysDir, updateCode], { encoding: 'utf8', env, timeout: 30000 });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim().split('\n').at(-1));
    assert.equal(parsed.status, 1, parsed.output);
    assert.match(parsed.output, /VERSION_CONFLICT/);

    const checkDb = await openLocalDb(dbPath);
    try {
      const fact = await getFact(checkDb, owner, { collection: 'shared', id: 'race.cli' });
      assert.equal(fact.version, 2);
      assert.equal(fact.content, 'Updated concurrently.');
    } finally { checkDb.close(); }
  });
});

test('doctor text shows confirm hint only when possibly stale facts exist and keeps JSON unchanged', async () => {
  await withTempEnv(async ({ dbPath, cliRun }) => {
    const db = await openLocalDb(dbPath);
    try {
      await setFactDirect(db, { collection: 'shared', fact_id: 'fresh.fact', content: 'Fresh note.', source: 'fixture' }, owner);
      const freshReports = await runDoctor(db, owner, ['shared']);
      assert.equal(freshReports[0].obsolescence.possibly_stale.length, 0);
      assert.doesNotMatch(doctorText(freshReports), /confirm with: shared-memory confirm <id>/);

      await setFactDirect(db, {
        collection: 'shared', fact_id: 'old.fact', content: 'Old note.', source: 'fixture',
        valid_from: pastDate(400) + 'T00:00:00.000Z', observed_at: pastDate(400) + 'T00:00:00.000Z'
      }, owner);
    } finally { db.close(); }
    await ageFact(dbPath, 'old.fact');

    const textRun = cliRun(['doctor']);
    assert.equal(textRun.status, 0, textRun.stderr);
    assert.match(textRun.stdout, /possibly stale old\.fact \(v1\) last confirmed \d+ day\(s\) ago\n  confirm with: shared-memory confirm <id>/);

    const jsonRun = cliRun(['doctor', '--json']);
    assert.equal(jsonRun.status, 0, jsonRun.stderr);
    const parsed = JSON.parse(jsonRun.stdout);
    assert.equal(parsed[0].obsolescence.possibly_stale.length, 1);
    assert.equal(JSON.stringify(parsed).includes('confirm with:'), false);
  });
});
