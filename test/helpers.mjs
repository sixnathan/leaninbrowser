// Shared test helpers: load page modules in Node (bundled by esbuild, which handles the JSON
// imports), and seeded randomness so a failing case can be replayed with SEED=<n>.
import { build } from 'esbuild';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = mkdtempSync(path.join(tmpdir(), 'lean-test-'));
// Bundles go inside the repo so their CodeMirror imports resolve to the same node_modules copy.
const BUNDLES = path.join(ROOT, 'test', '.build');

export async function load(srcFile) {
	const out = path.join(BUNDLES, srcFile.replace(/[/\\]/g, '_') + '.mjs');
	await build({ entryPoints: [path.join(ROOT, 'src', srcFile)], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error', external: ['@codemirror/*', '@lezer/*', '@replit/*'] });
	return import(pathToFileURL(out).href);
}

export const SEED = Number(process.env.SEED ?? Date.now() % 1e9);

export function rng(seed = SEED) {
	let a = seed >>> 0;
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)); // inclusive
	const pick = (xs) => xs[Math.floor(next() * xs.length)];
	const bytes = (n) => Uint8Array.from({ length: n }, () => int(0, 255));
	return { next, int, pick, bytes, chance: (p) => next() < p };
}

export function writeTemp(name, text) {
	const file = path.join(OUT, name);
	writeFileSync(file, text);
	return file;
}
