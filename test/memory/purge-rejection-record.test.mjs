/** Real PTY tests for "purge <id>" erasing rejection records and waiting proposals for never-saved IDs without weakening saved-fact checks. Fictional data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalKey } from '../../local/keys.mjs';
import { assistantPrincipal, ownerPrincipal } from '../../local/runtime.mjs';
import { approveProposal, proposeFact } from '../../src/memory/ledger.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { recordProposalOutcome } from '../../local/proposal-outcomes.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const hasPython = (() => {
  if (process.platform === 'win32') return false;
  const probe = spawnSync('python3', ['-c', 'import pty; print("ok")'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.trim() === 'ok';
})();

const PTY_SCRIPT = String.raw`
import json, os, pty, select, subprocess, sys, time
answer = sys.argv[1]
cancel_passphrase = sys.argv[2] == 'cancel-passphrase'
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
assert wait_for(b'Type the fact ID to confirm > '), out
os.write(master, answer.encode('utf-8') + b'\r')
if cancel_passphrase:
    if wait_for(b'Key passphrase > ', timeout=5):
        os.write(master, b'\x03')
drain(0.3)
try: status = proc.wait(timeout=10)
except subprocess.TimeoutExpired:
    proc.kill(); status = 'timeout'
drain(0.2)
print(json.dumps({'status': status, 'output': out.decode('utf-8', 'replace')}))
`;

function runPurgePty({ dir, db, keysDir, factId, answer = factId, cancelPassphrase = false, extraArgs = [] }) {
  const result = spawnSync('python3', [
    '-c', PTY_SCRIPT, answer, cancelPassphrase ? 'cancel-passphrase' : 'no',
    process.execPath, '--experimental-sqlite', CLI, '--db', db, '--keys-dir', keysDir, 'purge', factId, ...extraArgs
  ], {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, HOME: join(dir, 'home'), SHARED_MEMORY_HOME: join(dir, 'home memory'), SHARED_MEMORY_DB: '', SHARED_MEMORY_KEY_PASSPHRASE: '' },
    timeout: 30000
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

async function seedRejection(dbPath, factId, { collection = 'shared', reason = 'fictional rejection reason' } = {}) {
  const db = await openLocalDb(dbPath);
  try {
    const ok = await recordProposalOutcome(db, {
      owner_id: 'local-owner',
      collection_id: collection,
      proposal_id: `prop-${factId}`,
      command: { collection, fact_id: factId, operation: 'put', expected_version: 0, content: 'Fictional rejected note.', source: 'fictional' },
      outcome: 'rejected',
      reason
    });
    assert.equal(ok, true);
  } finally { db.close(); }
}

const countOutcomes = async (dbPath, factId, collection = 'shared') => {
  const db = await openLocalDb(dbPath);
  try {
    return db.raw.prepare('SELECT COUNT(*) AS n FROM memory_local_proposal_outcomes WHERE owner_id=? AND collection_id=? AND fact_id=?')
      .get('local-owner', collection, factId).n;
  } finally { db.close(); }
};

test('purge erases a rejection record for a never-saved ID without requiring a locked signing key', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-purge-reject-'));
  try {
    const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
    const factId = 'aurora.never-saved';
    await seedRejection(dbPath, factId, { reason: 'fictional reason to erase' });
    const db = await openLocalDb(dbPath);
    try {
      await createLocalKey(db, { keysDir, label: 'fictional locked key', passphrase: 'fictional-passphrase-1234', principal: ownerPrincipal() });
    } finally { db.close(); }

    const parsed = runPurgePty({ dir, db: dbPath, keysDir, factId });
    assert.equal(parsed.status, 0, parsed.output);
    assert.doesNotMatch(parsed.output, /Key passphrase/, 'signer must not be prompted when no saved fact exists');
    const jsonLines = parsed.output.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('{'));
    assert.equal(jsonLines.length, 1, parsed.output);
    assert.deepEqual(JSON.parse(jsonLines[0]), { status: 'rejection_record_erased', collection: 'shared', id: factId });
    assert.equal(await countOutcomes(dbPath, factId), 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('purge keeps NOT_FOUND when neither a saved fact nor a rejection record exists, or outcomes table is missing', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-purge-miss-'));
  try {
    const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
    (await openLocalDb(dbPath)).close();

    const missing = runPurgePty({ dir, db: dbPath, keysDir, factId: 'aurora.absent' });
    assert.equal(missing.status, 1, missing.output);
    assert.match(missing.output, /NOT_FOUND/);
    assert.doesNotMatch(missing.output, /rejection_record_erased/);

    const db = await openLocalDb(dbPath);
    try { db.raw.exec('DROP TABLE IF EXISTS memory_local_proposal_outcomes'); }
    finally { db.close(); }
    const noTable = runPurgePty({ dir, db: dbPath, keysDir, factId: 'aurora.no-table' });
    assert.equal(noTable.status, 1, noTable.output);
    assert.match(noTable.output, /NOT_FOUND/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('purge cancellation keeps the rejection record intact', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-purge-cancel-'));
  try {
    const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
    const factId = 'aurora.keep-rejection';
    await seedRejection(dbPath, factId);

    const cancelled = runPurgePty({ dir, db: dbPath, keysDir, factId, answer: 'nope' });
    assert.equal(cancelled.status, 0, cancelled.output);
    assert.match(cancelled.output, /Cancelled\./);
    assert.equal(await countOutcomes(dbPath, factId), 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('purge still requires the signer before erasing a saved fact', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-purge-saved-'));
  try {
    const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
    const factId = 'aurora.saved';
    const db = await openLocalDb(dbPath);
    try {
      await setFactDirect(db, { collection: 'shared', fact_id: factId, content: 'Fictional saved fact.', source: 'fictional' }, ownerPrincipal(), { unsigned: true });
      await createLocalKey(db, { keysDir, label: 'fictional locked key', passphrase: 'fictional-passphrase-1234', principal: ownerPrincipal() });
    } finally { db.close(); }

    const refused = runPurgePty({ dir, db: dbPath, keysDir, factId, cancelPassphrase: true });
    assert.notEqual(refused.status, 0, refused.output);
    assert.notEqual(refused.status, 'timeout');
    assert.match(refused.output, /Key passphrase > /);
    assert.match(refused.output, /PASSPHRASE_REQUIRED/);

    const check = await openLocalDb(dbPath);
    try {
      const row = check.raw.prepare('SELECT deleted FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?').get('local-owner', 'shared', factId);
      assert.equal(row.deleted, 0);
      assert.equal(check.raw.prepare('SELECT COUNT(*) AS n FROM memory_versions WHERE fact_id=?').get(factId).n, 1);
    } finally { check.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('purge of a saved fact still erases both the fact and any outcome record for it', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-purge-both-'));
  try {
    const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
    const factId = 'aurora.saved-and-rejected';
    const db = await openLocalDb(dbPath);
    try {
      await setFactDirect(db, { collection: 'shared', fact_id: factId, content: 'Fictional saved fact.', source: 'fictional' }, ownerPrincipal(), { unsigned: true });
      await recordProposalOutcome(db, {
        owner_id: 'local-owner', collection_id: 'shared', proposal_id: 'prop-old',
        command: { collection: 'shared', fact_id: factId, operation: 'put', expected_version: 1, content: 'Fictional rejected update.', source: 'fictional' },
        outcome: 'rejected', reason: 'not needed'
      });
    } finally { db.close(); }
    assert.equal(await countOutcomes(dbPath, factId), 1);

    const parsed = runPurgePty({ dir, db: dbPath, keysDir, factId });
    assert.equal(parsed.status, 0, parsed.output);
    const jsonLines = parsed.output.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('{'));
    assert.equal(jsonLines.length, 1, parsed.output);
    assert.deepEqual(JSON.parse(jsonLines[0]), { status: 'purged', collection: 'shared', id: factId, already_purged: false });
    assert.equal(await countOutcomes(dbPath, factId), 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

let proposalNumber = 0;
async function seedProposal(db, factId, { collection = 'shared', content = `Fictional waiting text ${++proposalNumber}.` } = {}) {
  const created = await proposeFact(db, assistantPrincipal({ client: 'fictional', collections: [collection] }), {
    collection, fact_id: factId, operation: 'put', expected_version: 0, content, source: 'fictional'
  });
  return { ...created, content };
}

async function withDb(dbPath, work) {
  const db = await openLocalDb(dbPath);
  try { return await work(db); } finally { db.close(); }
}

/** Every row of every table as one string, to show that a text is in none of them. */
const allRows = dbPath => withDb(dbPath, db => db.raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
  .map(({ name }) => JSON.stringify(db.raw.prepare(`SELECT * FROM "${name}"`).all())).join('\n'));

const jsonOutput = parsed => {
  const lines = parsed.output.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('{'));
  assert.equal(lines.length, 1, parsed.output);
  return JSON.parse(lines[0]);
};

test('purge of a never-saved ID discards its waiting proposals and rejection record, and nothing else', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-purge-waiting-'));
  try {
    const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
    const factId = 'aurora.proposed';
    await seedRejection(dbPath, factId, { reason: 'fictional reason to erase' });
    await seedRejection(dbPath, factId, { collection: 'other' });
    const { erased, kept } = await withDb(dbPath, async db => {
      const expired = await seedProposal(db, factId);
      const approved = await seedProposal(db, factId);
      await approveProposal(db, ownerPrincipal(), { collection: 'shared', proposal_id: approved.proposal_id, expected_digest: approved.digest });
      const waiting = await seedProposal(db, factId);
      const otherId = await seedProposal(db, 'aurora.other-id');
      const otherCollection = await seedProposal(db, factId, { collection: 'other' });
      // Set last: proposing cleans up expired rows.
      db.raw.prepare('UPDATE memory_proposals SET expires_at_ms=1 WHERE id=?').run(expired.proposal_id);
      return { erased: [expired, approved, waiting], kept: [otherId, otherCollection] };
    });
    const before = await allRows(dbPath);
    for (const { content } of [...erased, ...kept]) assert.ok(before.includes(content), content);

    const parsed = runPurgePty({ dir, db: dbPath, keysDir, factId });
    assert.equal(parsed.status, 0, parsed.output);
    assert.match(parsed.output, /with any saved versions, waiting proposals and rejection records\?/);
    assert.deepEqual(jsonOutput(parsed), { status: 'waiting_proposals_erased', collection: 'shared', id: factId, count: 3, rejection_record_erased: true });
    const after = await allRows(dbPath);
    for (const { content } of erased) assert.equal(after.includes(content), false, content);
    for (const { content } of kept) assert.ok(after.includes(content), content);
    assert.doesNotMatch(after, /fictional reason to erase/);
    assert.equal(await countOutcomes(dbPath, factId), 0, 'purging records no new rejection');
    assert.equal(await countOutcomes(dbPath, factId, 'other'), 1);
    await withDb(dbPath, db => {
      assert.deepEqual(db.raw.prepare('SELECT id FROM memory_proposals ORDER BY id').all().map(r => r.id), kept.map(p => p.proposal_id).sort());
      assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM memory_approvals').get().n, 0);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('purge of a never-saved ID with only a waiting proposal erases it, and cancelling keeps it', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-purge-only-waiting-'));
  try {
    const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
    const factId = 'aurora.only-waiting';
    const { content } = await withDb(dbPath, db => seedProposal(db, factId));

    const cancelled = runPurgePty({ dir, db: dbPath, keysDir, factId, answer: 'nope' });
    assert.match(cancelled.output, /Cancelled\./);
    assert.ok((await allRows(dbPath)).includes(content));

    const parsed = runPurgePty({ dir, db: dbPath, keysDir, factId });
    assert.equal(parsed.status, 0, parsed.output);
    assert.deepEqual(jsonOutput(parsed), { status: 'waiting_proposals_erased', collection: 'shared', id: factId, count: 1, rejection_record_erased: false });
    assert.equal((await allRows(dbPath)).includes(content), false);
    assert.equal(await countOutcomes(dbPath, factId), 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** A trigger stands in for another process acting between two of purge's own steps. */
async function purgeWhileAnotherActs(dir, action) {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys'), factId = 'aurora.raced';
  await seedRejection(dbPath, factId);
  const ids = await withDb(dbPath, async db => {
    const made = [await seedProposal(db, factId), await seedProposal(db, factId), await seedProposal(db, factId)];
    db.raw.exec(`CREATE TRIGGER fictional_other AFTER DELETE ON memory_proposals BEGIN ${action}; END`);
    return made.map(p => p.proposal_id);
  });
  return { dbPath, factId, ids, parsed: runPurgePty({ dir, db: dbPath, keysDir, factId }) };
}

test('purge carries on past a proposal decided meanwhile and counts only what it erased', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-purge-raced-'));
  try {
    // Deleting any one of the three removes another one first.
    const { dbPath, factId, parsed } = await purgeWhileAnotherActs(dir,
      "DELETE FROM memory_proposals WHERE id=(SELECT id FROM memory_proposals WHERE fact_id=OLD.fact_id LIMIT 1)");
    assert.equal(parsed.status, 0, parsed.output);
    const line = jsonOutput(parsed);
    assert.equal(line.status, 'waiting_proposals_erased');
    assert.ok(line.count >= 1 && line.count < 3, parsed.output);
    assert.equal(line.rejection_record_erased, true);
    await withDb(dbPath, db => assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM memory_proposals').get().n, 0));
    assert.equal(await countOutcomes(dbPath, factId), 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('purge does not claim success for an ID saved while it was erasing', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-purge-saved-meanwhile-'));
  try {
    const { dbPath, factId, parsed } = await purgeWhileAnotherActs(dir,
      "INSERT OR IGNORE INTO memory_facts(owner_id,collection_id,id,version,deleted,updated_at_ms) VALUES(OLD.owner_id,OLD.collection_id,OLD.fact_id,1,0,1)");
    assert.equal(parsed.status, 1, parsed.output);
    assert.match(parsed.output, /was saved while purge was running, so it is NOT erased/);
    assert.doesNotMatch(parsed.output, /_erased"/);
    await withDb(dbPath, db => assert.ok(db.raw.prepare('SELECT 1 FROM memory_facts WHERE id=?').get(factId)));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
