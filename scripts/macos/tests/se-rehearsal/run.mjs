// Manual Mac-only test. No production config, key name, DB or executable input.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createInterface as terminal } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { LOCAL_OWNER, openLocalDb } from '../../../../local/db.mjs';
import { approveWithPresence } from '../../../../local/presence-signer.mjs';
import { assistantPrincipal, ownerPrincipal } from '../../../../local/runtime.mjs';
import { proposeFact } from '../../../../src/memory/ledger.mjs';
import { publicKeyFingerprint, publicKeyId, registerOwnerKey, verifyCollectionChain } from '../../../../src/memory/attestation.mjs';
import { rehearseRecovery } from './recovery.mjs';
import { buildDevelopment, identifier } from './development.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const compileOnly = process.argv[2] === '--preflight';
assert.equal(process.platform, 'darwin');
assert.equal(process.argv.length, compileOnly ? 3 : 2);
if (!compileOnly) assert.ok(process.stdin.isTTY && process.stdout.isTTY, 'Interactive operator required');
process.umask(0o077);
const dir = mkdtempSync(join(tmpdir(), 'smm-se-'));
const name = `rehearsal-${randomUUID()}`;
let command = join(dir, 'MemoryStudioRehearsal');
const env = { PATH: '/usr/bin:/bin', HOME: homedir(), TMPDIR: dir };
const run = (bin, args) => execFileSync(bin, args, { env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
const digest = () => createHash('sha256').update(readFileSync(command)).digest('hex');
let ui, db, custodian, closed, pin, keep = false;
async function prompt(message, expected) {
  const answer = await ui.question(`\n${message}\nDigita ${expected} per continuare: `);
  if (answer !== expected) throw new Error('OPERATOR_STOP');
}

async function main() {
  await rehearseRecovery();
  console.log('PASS: ripristino offline, revoca indipendente e sostituzione (fixture software).');
  const fixture = join(dir, 'Fixture.swift');
  writeFileSync(fixture, `enum Fixture { static let name = "${name}" }\n`, { flag: 'wx' });
  const sources = [resolve(here, '../../app/StudioKeychainSigner.swift'),
    resolve(here, '../../presence-helper/PresenceHelperCLI.swift'), fixture, join(here, 'main.swift')];
  if (compileOnly) {
    run('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-O', '-D', 'SE_REHEARSAL',
      '-module-cache-path', join(dir, 'cache'), ...sources, '-o', command]);
    console.log('PASS: compile only, no provisioning.');
    return;
  }
  const signed = buildDevelopment(dir, sources, process.env.SMM_REHEARSAL_TEAM);
  command = signed.command;
  pin = digest();
  const check = () => {
    assert.equal(digest(), pin);
    run('/usr/bin/codesign', ['--verify', '--strict', '-R', `=${signed.requirement}`, command]);
  };
  check();
  console.log(`Apple Development, hardened runtime, gruppo dedicato: ${identifier}\nSHA-256: ${pin}`);
  ui = terminal({ input: process.stdin, output: process.stdout });
  console.log(`Solo Mac A, database isolato. Chiave dedicata: ${name}`);
  await prompt('Approva questo eseguibile locale e una sola chiave Secure Enclave (privateKeyUsage + biometryCurrentSet).\nRimozione automatica della sola chiave creata al termine. Nessun fallback.', 'CREA');
  check();
  run(command, ['check-absent']);
  custodian = spawn(command, ['provision'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  closed = once(custodian, 'close');
  custodian.stdin.on('error', () => {});
  const lines = createInterface({ input: custodian.stdout });
  const first = await lines[Symbol.asyncIterator]().next();
  if (first.done) throw new Error('PROVISION_FAILED');
  const provisioned = JSON.parse(first.value);
  check();
  const inspected = JSON.parse(run(command, ['inspect']));
  assert.deepEqual(inspected, provisioned);
  const public_jwk = inspected.jwk;
  const fingerprint = await publicKeyFingerprint(public_jwk);
  assert.equal(fingerprint, provisioned.fingerprint);
  const expectedKey = { public_jwk, key_id: await publicKeyId(public_jwk) };
  writeFileSync(join(dir, 'public.json'), JSON.stringify(provisioned), { flag: 'wx' });
  console.log('PASS: impronta pubblica verificata indipendentemente da Swift e Node:', fingerprint);
  db = await openLocalDb(join(dir, 'fixture.db'));
  const collection = 'shared', owner = ownerPrincipal({ collections: [collection] });
  await registerOwnerKey(db, owner, { ...expectedKey, label: name });
  const writer = assistantPrincipal({ client: 'fixture', collections: [collection] });
  const proposal = await proposeFact(db, writer, { collection, fact_id: 'fixture.aurora',
    operation: 'put', expected_version: 0, content: 'Aurora: il colore di prova è verde.', source: 'Fictional Touch ID rehearsal' });
  const ref = { id: proposal.proposal_id, collection, digest: proposal.digest };
  const counts = () => ['memory_approvals', 'memory_receipts', 'memory_versions', 'memory_receipt_attestations']
    .map(table => db.raw.prepare(`SELECT count(*) n FROM ${table}`).get().n);
  async function attempt() {
    check();
    assert.equal(custodian.exitCode, null);
    let exited;
    const presence = { command, args: ['--key-name', name], expectedKey, spawnImpl: (...args) => {
      const child = spawn(...args);
      exited = once(child, 'close');
      return child;
    } };
    try { return await approveWithPresence(db, ref, owner, { presence }); }
    finally {
      // The bridge may reap the child with SIGTERM after its last frame.
      if (exited) await exited;
    }
  }
  console.log(JSON.stringify(proposal.command, null, 2), '\nDigest:', proposal.digest);
  await prompt('1/2 Nel dialogo premi Annulla, senza usare il sensore.', 'ANNULLA');
  await assert.rejects(attempt, { code: 'USER_CANCELLED' });
  assert.deepEqual(counts(), [0, 0, 0, 0]);
  assert.equal(db.raw.prepare('SELECT status FROM memory_proposals WHERE id=?').get(ref.id).status, 'pending');
  console.log('PASS: annullamento senza approvazione, ricevuta, versione o firma.');
  await prompt(`2/2 Controlla operazione, testo e digest ${proposal.digest.slice(0, 12)}. Usa Touch ID una volta. Annulla un eventuale secondo prompt.`, 'FIRMA');
  assert.equal(await attempt(), 'saved');
  assert.deepEqual(counts(), [1, 1, 1, 1]);
  const result = await verifyCollectionChain(db, LOCAL_OWNER, collection);
  assert.equal(result.status, 'verified');
  assert.equal(result.verified_count, 1);
  console.log('PASS: ricevuta v1 con firma verificata.');
}

try {
  await main();
} catch (error) {
  console.error('STOP:', error.code ?? error.message);
  if (db) console.error('Ricevute:', db.raw.prepare('SELECT count(*) n FROM memory_receipts').get().n,
    'Firme:', db.raw.prepare('SELECT count(*) n FROM memory_receipt_attestations').get().n);
  process.exitCode = 1;
} finally {
  ui?.close();
  if (custodian) {
    custodian.stdin.end();
    const [code, signal] = await closed;
    if (code !== 0) console.error('Provisioning process:', signal ?? `exit ${code}`);
    try {
      assert.equal(digest(), pin);
      run(command, ['check-absent']);
      console.log(code === 0 ? 'PASS: chiave di prova rimossa.' : 'Nessuna chiave di prova residua rilevata.');
    } catch {
      console.error('Verificare il provisioning e la rimozione prima di riprovare:', name, dir);
      keep = true;
      process.exitCode = 1;
    }
    if (code !== 0) process.exitCode = 1;
  }
  db?.close();
  if (!keep) rmSync(dir, { recursive: true, force: true });
}
