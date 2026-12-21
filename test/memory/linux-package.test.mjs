import test from 'node:test';
import assert from 'node:assert/strict';
import { LICENSE_FILES, RUNTIME_FILES, NODE_VERSION, NODE_SHA256 } from '../../scripts/build-linux-app.mjs';

test('Linux package pins official amd64 Node and keeps a unique runtime allowlist',()=>{
 assert.equal(NODE_VERSION,'22.22.2');
 assert.match(NODE_SHA256,/^[a-f0-9]{64}$/);
 assert.ok(RUNTIME_FILES.includes('bin/shared-memory.mjs'));
 assert.ok(RUNTIME_FILES.includes('local/studio/assets/studio.js'));
 assert.ok(RUNTIME_FILES.includes('src/memory/ledger.mjs'));
 assert.equal(new Set(RUNTIME_FILES).size,RUNTIME_FILES.length);
 assert.ok(RUNTIME_FILES.every(p=>!/(^|\/)(test|tests|fixtures|docs|evals|node_modules)(\/|$)|\.(db|sqlite|pem|key|env)$/i.test(p)));
 assert.ok(LICENSE_FILES.includes('LICENSE'));
 assert.ok(LICENSE_FILES.includes('NOTICE'));
 assert.ok(LICENSE_FILES.includes('licenses/InterTight-OFL.txt'));
 assert.ok(!RUNTIME_FILES.includes('scripts/linux/studio.c'));
});
