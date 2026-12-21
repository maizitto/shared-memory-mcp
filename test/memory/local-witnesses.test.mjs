/** Local workspace witness evaluator: path safety, symlinks, hashes, JSON pointers, text, limits. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
	MAX_WITNESS_FILE_BYTES,
	resolveWorkspacePath,
	evaluateJsonPointer,
	evaluateWorkspaceWitness,
	evaluateCollectionWorkspaceWitnesses
} from '../../local/witnesses.mjs';

const sha256 = text => createHash('sha256').update(text).digest('hex');

let root, workspace, outside;
let helloHash;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'sm-witness-'));
	workspace = join(root, 'workspace');
	outside = join(root, 'outside');
	await mkdir(workspace, { recursive: true });
	await mkdir(outside, { recursive: true });
	await mkdir(join(workspace, 'config'));
	await writeFile(join(workspace, 'hello.txt'), 'fictional hello world');
	helloHash = sha256('fictional hello world');
	await writeFile(join(workspace, 'config', 'app.json'), JSON.stringify({
		name: 'fictional-app',
		flag: true,
		count: 3,
		nested: { 'a/b': 'slash', 'c~d': 'tilde' },
		list: [{ id: 'first' }, { id: 'second' }]
	}));
	await writeFile(join(workspace, 'broken.json'), 'not-json');
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

test('MAX_WITNESS_FILE_BYTES is 1 MiB', () => {
	assert.equal(MAX_WITNESS_FILE_BYTES, 1024 * 1024);
});

test('file_exists: regular file ok, missing file drifted', async () => {
	const ok = await evaluateWorkspaceWitness({ kind: 'file_exists', path: 'hello.txt' }, { workspaceDir: workspace });
	assert.deepEqual(ok, { kind: 'file_exists', path: 'hello.txt', status: 'ok' });
	// Leading './' is dropped like evidence.mjs.
	const dotted = await evaluateWorkspaceWitness({ kind: 'file_exists', path: './config/app.json' }, { workspaceDir: workspace });
	assert.equal(dotted.status, 'ok');
	const missing = await evaluateWorkspaceWitness({ kind: 'file_exists', path: 'nope.txt' }, { workspaceDir: workspace });
	assert.deepEqual(missing, { kind: 'file_exists', path: 'nope.txt', status: 'drifted', reason: 'FILE_MISSING' });
});

test('file_sha256: matching hash ok, mismatch reports observed hash', async () => {
	const ok = await evaluateWorkspaceWitness({ kind: 'file_sha256', path: 'hello.txt', sha256: helloHash }, { workspaceDir: workspace });
	assert.deepEqual(ok, { kind: 'file_sha256', path: 'hello.txt', status: 'ok' });
	const mismatch = await evaluateWorkspaceWitness({ kind: 'file_sha256', path: 'hello.txt', sha256: '0'.repeat(64) }, { workspaceDir: workspace });
	assert.deepEqual(mismatch, {
		kind: 'file_sha256', path: 'hello.txt', status: 'drifted', reason: 'SHA256_MISMATCH', observed: helloHash
	});
});

test('json_path: value, ~1/~0 escapes, array index, missing pointer, mismatch and invalid JSON', async () => {
	const evalPath = (pointer, expected, path = 'config/app.json') =>
		evaluateWorkspaceWitness({ kind: 'json_path', path, pointer, expected }, { workspaceDir: workspace });

	assert.equal((await evalPath('/name', 'fictional-app')).status, 'ok');
	assert.equal((await evalPath('/nested/a~1b', 'slash')).status, 'ok');
	assert.equal((await evalPath('/nested/c~0d', 'tilde')).status, 'ok');
	assert.equal((await evalPath('/list/1/id', 'second')).status, 'ok');
	assert.equal((await evalPath('/flag', true)).status, 'ok');
	assert.equal((await evalPath('/count', 3)).status, 'ok');

	const missing = await evalPath('/nested/missing', 'x');
	assert.deepEqual(missing, { kind: 'json_path', path: 'config/app.json', status: 'drifted', reason: 'POINTER_NOT_FOUND' });

	const mismatch = await evalPath('/count', 4);
	assert.deepEqual(mismatch, {
		kind: 'json_path', path: 'config/app.json', status: 'drifted', reason: 'VALUE_MISMATCH', observed: 3
	});

	const invalid = await evalPath('/name', 'x', 'broken.json');
	assert.deepEqual(invalid, { kind: 'json_path', path: 'broken.json', status: 'drifted', reason: 'INVALID_JSON' });

	// Prototype-related keys are refused even if present as own JSON properties.
	assert.deepEqual(evaluateJsonPointer({ ok: 1 }, '/__proto__'), { found: false, value: undefined });
	assert.deepEqual(evaluateJsonPointer({ ok: 1 }, '/constructor'), { found: false, value: undefined });
	assert.deepEqual(evaluateJsonPointer({ ok: 1 }, '/prototype'), { found: false, value: undefined });
	assert.equal(evaluateJsonPointer({ ok: 1 }, '/ok').value, 1);
	assert.deepEqual(evaluateJsonPointer({ ok: 1 }, ''), { found: true, value: { ok: 1 } });
	assert.deepEqual(evaluateJsonPointer([1, 2], '/2'), { found: false, value: undefined });
	assert.deepEqual(evaluateJsonPointer([1, 2], '/01'), { found: false, value: undefined });
});

test('text_contains: matching substring ok, absent needle drifted', async () => {
	const ok = await evaluateWorkspaceWitness({ kind: 'text_contains', path: 'hello.txt', needle: 'fictional hello' }, { workspaceDir: workspace });
	assert.deepEqual(ok, { kind: 'text_contains', path: 'hello.txt', status: 'ok' });
	const missing = await evaluateWorkspaceWitness({ kind: 'text_contains', path: 'hello.txt', needle: 'absent-needle' }, { workspaceDir: workspace });
	assert.deepEqual(missing, { kind: 'text_contains', path: 'hello.txt', status: 'drifted', reason: 'TEXT_NOT_FOUND' });
});

test('fact_version witnesses are skipped by the workspace evaluator', async () => {
	const skipped = await evaluateWorkspaceWitness({ kind: 'fact_version', fact_id: 'fact-a', version: 2 }, { workspaceDir: workspace });
	assert.deepEqual(skipped, { kind: 'fact_version', status: 'skipped', reason: 'NOT_A_WORKSPACE_WITNESS' });
});

test('path traversal and malformed relative paths are refused', async () => {
	await writeFile(join(outside, 'secret.txt'), 'fictional-outside');
	for (const bad of ['../outside/secret.txt', '/etc/passwd', 'a\\b', '', 'a/../b', 'a/./b', 'a//b', '.', '..']) {
		await assert.rejects(resolveWorkspacePath(workspace, bad), error => error.code === 'INVALID_PATH', JSON.stringify(bad));
	}
	const result = await evaluateWorkspaceWitness({ kind: 'file_exists', path: '../outside/secret.txt' }, { workspaceDir: workspace });
	assert.deepEqual(result, { kind: 'file_exists', path: '../outside/secret.txt', status: 'unverifiable', reason: 'INVALID_PATH' });
});

test('symlinks escaping the workspace are refused, inside symlinks still resolve', async () => {
	await writeFile(join(outside, 'secret.txt'), 'fictional-outside');
	await symlink(join(outside, 'secret.txt'), join(workspace, 'escape.txt'));
	await symlink(outside, join(workspace, 'escape-dir'));
	await symlink(join(workspace, 'hello.txt'), join(workspace, 'inside-link.txt'));

	await assert.rejects(resolveWorkspacePath(workspace, 'escape.txt'), error => error.code === 'SYMLINK_OUTSIDE_WORKSPACE');
	await assert.rejects(resolveWorkspacePath(workspace, 'escape-dir/secret.txt'), error => error.code === 'SYMLINK_OUTSIDE_WORKSPACE');

	const direct = await evaluateWorkspaceWitness({ kind: 'file_exists', path: 'escape.txt' }, { workspaceDir: workspace });
	assert.deepEqual(direct, { kind: 'file_exists', path: 'escape.txt', status: 'unverifiable', reason: 'SYMLINK_OUTSIDE_WORKSPACE' });
	const intermediate = await evaluateWorkspaceWitness({ kind: 'file_exists', path: 'escape-dir/secret.txt' }, { workspaceDir: workspace });
	assert.equal(intermediate.status, 'unverifiable');
	assert.equal(intermediate.reason, 'SYMLINK_OUTSIDE_WORKSPACE');

	const inside = await evaluateWorkspaceWitness({ kind: 'file_sha256', path: 'inside-link.txt', sha256: helloHash }, { workspaceDir: workspace });
	assert.equal(inside.status, 'ok');
});

test('files larger than 1 MiB are unverifiable when their content is needed', async () => {
	await writeFile(join(workspace, 'big.txt'), Buffer.alloc(MAX_WITNESS_FILE_BYTES + 1, 0x61));
	const result = await evaluateWorkspaceWitness({ kind: 'file_sha256', path: 'big.txt', sha256: 'a'.repeat(64) }, { workspaceDir: workspace });
	assert.deepEqual(result, { kind: 'file_sha256', path: 'big.txt', status: 'unverifiable', reason: 'FILE_TOO_LARGE' });
	const exists = await evaluateWorkspaceWitness({ kind: 'file_exists', path: 'big.txt' }, { workspaceDir: workspace });
	assert.deepEqual(exists, { kind: 'file_exists', path: 'big.txt', status: 'ok' }, 'existence does not read the file');
});

test('directories and special files are reported as not regular files', async () => {
	await mkdir(join(workspace, 'folder'));
	const result = await evaluateWorkspaceWitness({ kind: 'file_exists', path: 'folder' }, { workspaceDir: workspace });
	assert.deepEqual(result, { kind: 'file_exists', path: 'folder', status: 'drifted', reason: 'NOT_A_REGULAR_FILE' });
	if (process.platform !== 'win32') {
		// M08: fstat validation through the opened descriptor refuses a FIFO without blocking on open.
		try { execFileSync('mkfifo', [join(workspace, 'named.pipe')]); } catch { return; }
		const fifo = await evaluateWorkspaceWitness({ kind: 'file_exists', path: 'named.pipe' }, { workspaceDir: workspace });
		assert.deepEqual(fifo, { kind: 'file_exists', path: 'named.pipe', status: 'drifted', reason: 'NOT_A_REGULAR_FILE' });
	}
});

test('workspace directory itself is validated', async () => {
	await assert.rejects(resolveWorkspacePath(join(root, 'missing-dir'), 'hello.txt'), error => error.code === 'INVALID_WORKSPACE');
	await assert.rejects(resolveWorkspacePath(join(workspace, 'hello.txt'), 'x'), error => error.code === 'INVALID_WORKSPACE');
});

test('evaluateCollectionWorkspaceWitnesses aggregates current facts and skips deleted rows', async () => {
	const rows = [
		{
			id: 'fact-a', deleted: 0,
			payload_json: JSON.stringify({
				witnesses: [
					{ kind: 'fact_version', fact_id: 'other', version: 1 },
					{ kind: 'file_exists', path: 'hello.txt' }
				]
			})
		},
		{
			id: 'fact-b', deleted: 0,
			payload: {
				witnesses: [
					{ kind: 'file_sha256', path: 'hello.txt', sha256: '0'.repeat(64) },
					{ kind: 'text_contains', path: 'hello.txt', needle: 'absent-needle' }
				]
			}
		},
		{ id: 'fact-c', deleted: 0, payload_json: JSON.stringify({ witnesses: [{ kind: 'file_exists', path: 'nope.txt' }] }) },
		{ id: 'fact-deleted', deleted: 1, payload_json: JSON.stringify({ witnesses: [{ kind: 'file_exists', path: 'nope.txt' }] }) },
		{ id: 'fact-d', deleted: 0, payload_json: JSON.stringify({ witnesses: [{ kind: 'file_sha256', path: 'hello.txt', sha256: helloHash }] }) }
	];
	const summary = await evaluateCollectionWorkspaceWitnesses(rows, { workspaceDir: workspace });
	assert.deepEqual(summary, {
		workspace,
		checked_facts: 4,
		checked_witnesses: 5,
		drifted: 3,
		unverifiable: 0,
		ok_count: 2,
		drifted_fact_ids: ['fact-b', 'fact-c']
	});
});
