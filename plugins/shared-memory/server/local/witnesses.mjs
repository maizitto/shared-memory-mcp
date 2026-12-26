/**
 * Local evaluator for workspace witnesses declared by facts.
 * Local-only module: never imported by the public Worker. Reads workspace files safely:
 * path traversal refused, symlinks escaping the workspace refused, special files/directories refused,
 * reads capped at MAX_WITNESS_FILE_BYTES. Evaluation is advisory: it never approves, rewrites or deletes facts.
 */
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { join, sep } from 'node:path';
import { createHash } from 'node:crypto';

export const MAX_WITNESS_FILE_BYTES = 1024 * 1024;
const WORKSPACE_KINDS = ['file_exists', 'file_sha256', 'json_path', 'text_contains'];

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const codedError = code => { const error = new Error(code); error.code = code; return error; };

/** Same workspace-relative path rules as src/memory/evidence.mjs. */
function normalizeRelPath(value) {
	if (typeof value !== 'string' || !value.length || value.length > 256 || value.includes('\0') || value.startsWith('/') || value.includes('\\')) {
		throw codedError('INVALID_PATH');
	}
	let path = value;
	while (path.startsWith('./')) path = path.slice(2);
	if (!path || path.length > 256) throw codedError('INVALID_PATH');
	for (const segment of path.split('/')) {
		if (segment === '' || segment === '.' || segment === '..') throw codedError('INVALID_PATH');
	}
	return path;
}

const isInside = (root, candidate) => candidate === root || candidate.startsWith(root + sep);

/**
 * Resolve a workspace-relative path to its real location, refusing anything outside the workspace.
 * Symlinks are followed only when their real target stays inside realpath(workspaceDir); otherwise
 * the promise rejects with error code SYMLINK_OUTSIDE_WORKSPACE.
 */
export async function resolveWorkspacePath(workspaceDir, relPath) {
	if (typeof workspaceDir !== 'string' || !workspaceDir.length) throw codedError('INVALID_WORKSPACE');
	let root;
	try { root = await realpath(workspaceDir); }
	catch { throw codedError('INVALID_WORKSPACE'); }
	const rootStat = await stat(root).catch(() => null);
	if (!rootStat || !rootStat.isDirectory()) throw codedError('INVALID_WORKSPACE');

	const rel = normalizeRelPath(relPath);
	const segments = rel.split('/');
	let current = root;
	for (let i = 0; i < segments.length; i++) {
		const next = join(current, segments[i]);
		let entry;
		try { entry = await lstat(next); }
		catch (error) {
			if (error?.code === 'ENOENT') return join(current, ...segments.slice(i));
			throw error;
		}
		if (entry.isSymbolicLink()) {
			let resolved;
			try { resolved = await realpath(next); }
			catch (error) {
				// Broken symlink: never follow it, let the evaluator report the file as missing.
				if (error?.code === 'ENOENT') return next;
				throw error;
			}
			if (!isInside(root, resolved)) throw codedError('SYMLINK_OUTSIDE_WORKSPACE');
			current = resolved;
		} else {
			current = next;
		}
	}
	if (!isInside(root, current)) throw codedError('SYMLINK_OUTSIDE_WORKSPACE');
	return current;
}

/** RFC 6901 JSON Pointer evaluation. Rejects prototype-related keys via Object.hasOwn and an explicit blocklist. */
export function evaluateJsonPointer(doc, pointer) {
	if (typeof pointer !== 'string') return { found: false, value: undefined };
	if (pointer === '') return { found: true, value: doc };
	if (!pointer.startsWith('/')) return { found: false, value: undefined };
	const rawTokens = pointer.slice(1).split('/');
	for (const token of rawTokens) if (/~(?![01])/.test(token)) return { found: false, value: undefined };
	let current = doc;
	for (const raw of rawTokens) {
		const token = raw.replace(/~1/g, '/').replace(/~0/g, '~');
		if (token === '__proto__' || token === 'constructor' || token === 'prototype') return { found: false, value: undefined };
		if (Array.isArray(current)) {
			if (!/^(?:0|[1-9]\d*)$/.test(token)) return { found: false, value: undefined };
			const index = Number(token);
			if (!Number.isSafeInteger(index) || index >= current.length) return { found: false, value: undefined };
			current = current[index];
		} else if (current !== null && typeof current === 'object') {
			if (!Object.hasOwn(current, token)) return { found: false, value: undefined };
			current = current[token];
		} else {
			return { found: false, value: undefined };
		}
	}
	return { found: true, value: current };
}

/** Evaluate one witness against a local workspace directory. */
export async function evaluateWorkspaceWitness(witness, { workspaceDir } = {}) {
	const kind = witness?.kind;
	if (kind === 'fact_version') return { kind: 'fact_version', status: 'skipped', reason: 'NOT_A_WORKSPACE_WITNESS' };
	if (!isPlainObject(witness) || !WORKSPACE_KINDS.includes(kind)) {
		return { kind: typeof kind === 'string' ? kind : null, status: 'unverifiable', reason: 'INVALID_WITNESS' };
	}
	const base = { kind, path: witness.path };
	const ok = () => ({ ...base, status: 'ok' });
	const drifted = reason => ({ ...base, status: 'drifted', reason });
	const unverifiable = reason => ({ ...base, status: 'unverifiable', reason });

	if (kind === 'file_sha256' && typeof witness.sha256 !== 'string') return unverifiable('INVALID_WITNESS');
	if (kind === 'json_path' && typeof witness.pointer !== 'string') return unverifiable('INVALID_WITNESS');
	if (kind === 'text_contains' && (typeof witness.needle !== 'string' || !witness.needle.length)) return unverifiable('INVALID_WITNESS');

	let resolvedPath;
	try { resolvedPath = await resolveWorkspacePath(workspaceDir, witness.path); }
	catch (error) {
		const code = error?.code;
		if (code === 'SYMLINK_OUTSIDE_WORKSPACE') return unverifiable('SYMLINK_OUTSIDE_WORKSPACE');
		if (code === 'INVALID_PATH') return unverifiable('INVALID_PATH');
		if (code === 'INVALID_WORKSPACE') return unverifiable('INVALID_WORKSPACE');
		if (code === 'ENOTDIR') return drifted('FILE_MISSING');
		return unverifiable('IO_ERROR');
	}

	// M08: validate and read through the same file descriptor, so a concurrent replacement or growth
	// between the check and the read cannot bypass the regular-file or size limits.
	const flags = (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
	let handle = null;
	let buffer;
	try {
		handle = await open(resolvedPath, flags);
		const info = await handle.stat();
		if (!info.isFile()) return drifted('NOT_A_REGULAR_FILE');
		// Existence needs no content, so the read limit does not apply: real lockfiles often exceed it.
		if (kind === 'file_exists') return ok();
		if (info.size > MAX_WITNESS_FILE_BYTES) return unverifiable('FILE_TOO_LARGE');
		const chunks = [];
		let total = 0;
		const scratch = Buffer.allocUnsafe(64 * 1024);
		for (;;) {
			const { bytesRead } = await handle.read(scratch, 0, scratch.length, null);
			if (!bytesRead) break;
			total += bytesRead;
			if (total > MAX_WITNESS_FILE_BYTES) return unverifiable('FILE_TOO_LARGE');
			chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
		}
		buffer = Buffer.concat(chunks, total);
	} catch (error) {
		if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return drifted('FILE_MISSING');
		return unverifiable('IO_ERROR');
	} finally {
		if (handle) { try { await handle.close(); } catch { /* already closed */ } }
	}
	if (buffer.length > MAX_WITNESS_FILE_BYTES) return unverifiable('FILE_TOO_LARGE');

	if (kind === 'file_sha256') {
		const actual = createHash('sha256').update(buffer).digest('hex');
		if (actual === witness.sha256) return ok();
		return { ...base, status: 'drifted', reason: 'SHA256_MISMATCH', observed: actual };
	}
	if (kind === 'json_path') {
		let doc;
		try { doc = JSON.parse(buffer.toString('utf8')); }
		catch { return drifted('INVALID_JSON'); }
		const { found, value } = evaluateJsonPointer(doc, witness.pointer);
		if (!found) return drifted('POINTER_NOT_FOUND');
		if (!Object.is(value, witness.expected)) {
			return { ...base, status: 'drifted', reason: 'VALUE_MISMATCH', observed: value };
		}
		return ok();
	}
	if (kind === 'text_contains') {
		if (buffer.toString('utf8').includes(witness.needle)) return ok();
		return drifted('TEXT_NOT_FOUND');
	}
	return unverifiable('INVALID_WITNESS');
}

function payloadOf(row) {
	if (!isPlainObject(row)) return {};
	if (isPlainObject(row.payload)) return row.payload;
	if (typeof row.payload_json === 'string') {
		try {
			const parsed = JSON.parse(row.payload_json);
			if (isPlainObject(parsed)) return parsed;
		} catch { /* fall through */ }
	}
	if (isPlainObject(row.payload_json)) return row.payload_json;
	return row;
}

const isDeleted = row => !!row && (row.deleted === true || row.deleted === 1 || row.deleted === '1');

/**
 * Evaluate every workspace witness present on current (non-deleted) facts.
 * Summary: { workspace, checked_facts, checked_witnesses, drifted, unverifiable, ok_count, drifted_fact_ids }.
 */
export async function evaluateCollectionWorkspaceWitnesses(rows, { workspaceDir } = {}) {
	let checked_facts = 0, checked_witnesses = 0, drifted = 0, unverifiable = 0, ok_count = 0;
	const driftedIds = new Set();
	for (const row of Array.isArray(rows) ? rows : []) {
		if (!isPlainObject(row) || isDeleted(row)) continue;
		const payload = payloadOf(row);
		const witnesses = Array.isArray(payload.witnesses) ? payload.witnesses : [];
		const workspaceWitnesses = witnesses.filter(w => isPlainObject(w) && WORKSPACE_KINDS.includes(w.kind));
		if (!workspaceWitnesses.length) continue;
		const factId = typeof row.id === 'string' ? row.id : typeof row.fact_id === 'string' ? row.fact_id : null;
		checked_facts++;
		for (const witness of workspaceWitnesses) {
			checked_witnesses++;
			const result = await evaluateWorkspaceWitness(witness, { workspaceDir });
			if (result.status === 'ok') ok_count++;
			else if (result.status === 'drifted') {
				drifted++;
				if (factId) driftedIds.add(factId);
			} else unverifiable++;
		}
	}
	return {
		workspace: workspaceDir,
		checked_facts,
		checked_witnesses,
		drifted,
		unverifiable,
		ok_count,
		drifted_fact_ids: [...driftedIds].sort(cmp)
	};
}
