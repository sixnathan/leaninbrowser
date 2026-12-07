// Packs the built library (everything beyond Init) for the page to fetch on demand.
// Writes build/mathlib/out/: library.json (module -> imports and file locations) and
// lib-<hash>.pack.gz files of ~16 MB each (named by content, so browsers can cache them for good), ordered bottom-up so foundational modules share packs.
// Only modules whose whole import closure built are included.
// Usage: node scripts/mathlib/pack.mjs [--target=Mathlib] [--out=dir]
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { WORK, moduleGraph, packTargets, relPath } from './graph.mjs';

const TARGETS = (process.argv.find((a) => a.startsWith('--target='))?.split('=')[1] ?? 'Mathlib').split(',');
const LIB = join(WORK, 'lib');
const OUT = resolve(process.argv.find((a) => a.startsWith('--out='))?.split('=')[1] ?? join(WORK, 'out'));
// Small packs waste less when a file needs only part of the library; Cloudflare serves at most
// 25 MiB per file.
const PACK_BYTES = 16 * 1024 * 1024;
const MAX_SERVED = 25 * 1024 * 1024;
const EXTS = ['.olean', '.olean.private', '.olean.server', '.ir', '.ir.sig'];

const graph = moduleGraph(packTargets(TARGETS));
const built = new Map();
const isBuilt = (m) => {
	if (built.has(m)) return built.get(m);
	built.set(m, true); // cycles cannot happen in Lean imports; guards recursion anyway
	const ok = existsSync(join(LIB, `${relPath(m)}.olean`)) && graph.get(m).every(isBuilt);
	built.set(m, ok);
	return ok;
};
const modules = [...graph.keys()].filter(isBuilt);

// Bottom-up order (imports before importers), ties by name for locality.
const order = [];
const seen = new Set();
const visit = (m) => {
	if (seen.has(m)) return;
	seen.add(m);
	for (const d of [...graph.get(m)].sort()) visit(d);
	order.push(m);
};
// The root goes last: it imports modules from everywhere, and visiting it first would reorder
// (and so rename) every pack.
for (const m of [...modules].sort()) if (m !== 'Mathlib') visit(m);
if (modules.includes('Mathlib')) visit('Mathlib');

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const packs = [];
const entries = {};
let parts = [];
let size = 0;
let waiting = 0; // files placed in the pack being filled (some may be empty)
const flush = () => {
	if (!waiting) return;
	const raw = Buffer.concat(parts);
	const gz = gzipSync(raw, { level: 9 });
	if (gz.length > MAX_SERVED) throw new Error(`pack ${packs.length} is ${gz.length} bytes compressed`);
	const sha256 = createHash('sha256').update(gz).digest('hex');
	const path = `lib-${sha256.slice(0, 16)}.pack.gz`;
	writeFileSync(join(OUT, path), gz);
	packs.push({ path, bytes: gz.length, uncompressedBytes: raw.length, sha256 });
	console.log(`${path}: ${(raw.length / 1e6).toFixed(1)} MB -> ${(gz.length / 1e6).toFixed(1)} MB`);
	parts = [];
	size = 0;
	waiting = 0;
};
for (const m of order) {
	if (!built.get(m)) continue;
	const files = [];
	for (const ext of EXTS) {
		const rel = `${relPath(m)}${ext}`;
		const file = join(LIB, rel);
		if (!existsSync(file)) continue;
		const data = readFileSync(file);
		files.push([rel, packs.length, size, data.length]);
		waiting++;
		parts.push(data);
		size += data.length;
	}
	entries[m] = { i: graph.get(m), f: files };
	if (size >= PACK_BYTES) flush();
}
flush();
const total = packs.reduce((n, p) => n + p.bytes, 0);
const raw = packs.reduce((n, p) => n + p.uncompressedBytes, 0);
writeFileSync(join(OUT, 'library.json'), JSON.stringify({ schemaVersion: 1, packs, modules: entries }));
console.log(`${modules.length}/${graph.size} modules, ${packs.length} packs, ${(raw / 1e9).toFixed(2)} GB -> ${(total / 1e9).toFixed(2)} GB`);
