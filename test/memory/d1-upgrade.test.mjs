import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const sql = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const fresh = sql('../../migrations/0001_bootstrap.sql');
const legacy = sql('../fixtures/legacy/0001_bootstrap-v0.8.0.sql');
const oauth = sql('../../migrations/0002_oauth.sql');
const upgrade = sql('../../migrations/0003_capacity_attestations.sql');
const schema = db => db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();

test('D1 0003 preserves prior facts and converges on the fresh schema including the receipt guard', () => {
  const db = new DatabaseSync(':memory:');
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(fresh + oauth);
    const expected = schema(reference);
    reference.exec(upgrade);
    assert.deepEqual(schema(reference), expected);
    db.exec(legacy + oauth);
    db.exec(`INSERT INTO memory_facts VALUES ('owner','shared','aurora.test',1,0,0,NULL,1);
      INSERT INTO memory_versions VALUES ('owner','shared','aurora.test',1,'put','{}','fixture',1);`);
    const rows = () => db.prepare('SELECT * FROM memory_facts JOIN memory_versions ON id=fact_id').all();
    const before = rows();
    db.exec(upgrade);
    assert.deepEqual(schema(db), expected);
    assert.deepEqual(rows(), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.throws(() => db.exec(`INSERT INTO memory_receipts VALUES
      ('owner','shared','r','digest','p','a','aurora.test','put',2,'fixture',2)`), /APPROVAL_REQUIRED/);
  } finally {
    db.close();
    reference.close();
  }
});
