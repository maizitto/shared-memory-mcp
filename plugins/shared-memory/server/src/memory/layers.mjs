/**
 * Layered memory overlay resolution over an ordered stack of collections.
 * Pure module (no I/O, no Node imports): Worker-safe on Cloudflare Workers and Node 22+.
 * Layers are ordered from lowest to highest precedence; a higher layer overrides a lower layer for the same fact id.
 * Only current (not deleted, not expired, already valid) facts participate, so a stale upper-layer fact never shadows a live lower one.
 */
import { MemoryError, authorize, currentRows, factView, identifier, isCurrent, strict } from './ledger.mjs';

const fail = code => { throw new MemoryError(code); };
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const MAX_LAYERS = 8;

function normalizeLayers(layers) {
	if (!Array.isArray(layers) || layers.length < 1 || layers.length > MAX_LAYERS) fail('INVALID_ARGUMENTS');
	const seen = new Set(), out = [];
	for (const layer of layers) {
		if (typeof layer !== 'string') fail('INVALID_ARGUMENTS');
		try { identifier(layer); }
		catch (error) { if (error instanceof MemoryError) fail('INVALID_ARGUMENTS'); throw error; }
		if (seen.has(layer)) fail('INVALID_ARGUMENTS');
		seen.add(layer);
		out.push(layer);
	}
	return out;
}

async function loadLayers(db, principal, layers) {
	let owner = null;
	for (const layer of layers) {
		const [layerOwner] = authorize(principal, layer, 'memory:read');
		owner ??= layerOwner;
	}
	const perLayer = [];
	for (const layer of layers) {
		const rows = (await currentRows(db, owner, layer)).filter(row => isCurrent(row));
		perLayer.push(rows);
	}
	// fact id -> { layerIndex, row, overrides? } ; later layers win and record provenance from lower current layers.
	const winners = new Map();
	for (let i = 0; i < layers.length; i++) {
		for (const row of perLayer[i]) {
			const existing = winners.get(row.id);
			if (existing) {
				const overrides = existing.overrides
					? [...existing.overrides, { layer: layers[existing.layerIndex], version: existing.row.version }]
					: [{ layer: layers[existing.layerIndex], version: existing.row.version }];
				winners.set(row.id, { layerIndex: i, row, overrides });
			} else {
				winners.set(row.id, { layerIndex: i, row });
			}
		}
	}
	return { winners, layers };
}

function layeredFact(entry, layers) {
	const out = { ...factView(entry.row), layer: layers[entry.layerIndex] };
	if (entry.overrides && entry.overrides.length) out.overrides = entry.overrides;
	return out;
}

/**
 * Resolve a layered view over the requested collections.
 * layers: array of 1..MAX_LAYERS unique collection ids, ordered lowest -> highest precedence.
 * Returns { layers, facts, total_facts, override_count, has_more }.
 */
export async function resolveLayeredFacts(db, principal, args) {
	strict(args, ['layers', 'limit'], ['layers']);
	const layers = normalizeLayers(args.layers);
	const limit = args.limit ?? 50;
	if (!Number.isInteger(limit) || limit < 1 || limit > 50) fail('INVALID_LIMIT');
	const { winners } = await loadLayers(db, principal, layers);
	const resolved = [...winners.values()]
		.sort((a, b) => cmp(a.row.id, b.row.id))
		.map(entry => layeredFact(entry, layers));
	const override_count = resolved.filter(fact => fact.overrides !== undefined).length;
	return {
		layers: [...layers],
		facts: resolved.slice(0, limit),
		total_facts: resolved.length,
		override_count,
		has_more: resolved.length > limit
	};
}

/** Resolve a single fact id through the layer stack, or fail with NOT_FOUND. */
export async function resolveLayeredFact(db, principal, args) {
	strict(args, ['layers', 'id'], ['layers', 'id']);
	const layers = normalizeLayers(args.layers);
	const { winners } = await loadLayers(db, principal, layers);
	const id = identifier(args.id);
	const entry = winners.get(id);
	if (!entry) fail('NOT_FOUND');
	return layeredFact(entry, layers);
}
