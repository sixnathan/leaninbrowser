// Compiles Mathlib (and the parts of Lean, Std and Mathlib's dependencies it needs) to wasm32
// library files with the browser's own Lean, under Node, in dependency order.
//
// Each module compiles in a worker thread of this one process, all instantiated from a single
// compiled WebAssembly.Module: V8 shares the machine code (optimised tiers included) across them,
// where separate processes would each recompile Lean and start out in the slow baseline tier.
//
// Usage: node --stack-size=4000 scripts/mathlib/build.mjs [--jobs=N] [--target=Mathlib]
//          [--priority=A,B] [--dry-run]
// --priority builds the import closure of the given modules first, so they can be packed early.
// Expects build/mathlib/ to hold: lean4/ (Lean sources at the browser build's commit), mathlib4/
// (Mathlib with its packages fetched), tool/lean.{mjs,wasm}, and lib/ seeded with Init by
// seed-init.mjs. Output goes to build/mathlib/lib, logs to build/mathlib/logs.
import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORK, moduleGraph, relPath, rootOf, sourceOf } from './graph.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(WORK, 'lib');
const LOGS = join(WORK, 'logs');
const TOOL = join(WORK, 'tool/lean.mjs');
const THREAD = join(HERE, 'lean-thread.mjs');

const arg = (name, def) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? def;
const CORES = availableParallelism();
const JOBS = Number(arg('jobs', CORES));
const TARGETS = arg('target', 'Mathlib').split(',');
const DRY = process.argv.includes('--dry-run');
const PRIORITY = arg('priority', '').split(',').filter(Boolean);

const graph = moduleGraph(TARGETS);

// Longest chain of dependents above each module: run those first.
const dependents = new Map([...graph.keys()].map((m) => [m, []]));
for (const [m, deps] of graph) for (const d of deps) dependents.get(d).push(m);
const height = new Map();
const heightOf = (m) => {
	if (height.has(m)) return height.get(m);
	height.set(m, 0);
	const h = 1 + Math.max(0, ...dependents.get(m).map(heightOf));
	height.set(m, h);
	return h;
};
for (const m of graph.keys()) heightOf(m);
const urgent = new Set(PRIORITY.length ? moduleGraph(PRIORITY).keys() : []);
const rank = (m) => (urgent.has(m) ? 1e6 : 0) + height.get(m);

const outBase = (mod) => join(LIB, relPath(mod));
const upToDate = (mod) => {
	const o = `${outBase(mod)}.olean`;
	if (!existsSync(o) || !existsSync(`${outBase(mod)}.ir`)) return false;
	const t = statSync(o).mtimeMs;
	return statSync(sourceOf(mod)).mtimeMs <= t && graph.get(mod).every((d) => existsSync(`${outBase(d)}.olean`) && statSync(`${outBase(d)}.olean`).mtimeMs <= t);
};

const byPkg = {};
for (const m of graph.keys()) byPkg[m.split('.')[0]] = (byPkg[m.split('.')[0]] ?? 0) + 1;
console.log(`${graph.size} modules for ${TARGETS.join(', ')}:`, JSON.stringify(byPkg), urgent.size ? `${urgent.size} first` : '');
if (DRY) process.exit(0);

mkdirSync(LOGS, { recursive: true });
const done = new Set();
const failed = new Set();
const blocked = new Set();
const running = new Map();
const started = Date.now();
const timesFile = join(LOGS, 'times.tsv');
// Built and current, along with everything below it (Lean reads the whole import closure).
const current = new Map();
const isCurrent = (m) => {
	if (!current.has(m)) current.set(m, graph.get(m).every(isCurrent) && upToDate(m));
	return current.get(m);
};
for (const m of graph.keys()) if (isCurrent(m)) done.add(m);
console.log(`${done.size} already built`);
const wasmModule = await WebAssembly.compile(readFileSync(join(WORK, 'tool/lean.wasm')));

function status() {
	const total = graph.size;
	const finished = done.size + failed.size + blocked.size;
	const mins = (Date.now() - started) / 60000;
	writeFileSync(
		join(LOGS, 'status.json'),
		JSON.stringify({ total, done: done.size, failed: [...failed], blocked: blocked.size, running: [...running.keys()], minutes: Math.round(mins) }, null, 1)
	);
	return `[${finished}/${total}] ${mins.toFixed(1)}min`;
}

// Lean's own threads for one module: more when few modules are ready, so the long chains of
// dependencies still use the idle cores.
function threadsFor(ready) {
	return Math.max(1, Math.min(4, Math.floor(CORES / Math.max(1, running.size + ready))));
}

function run(mod, ready) {
	const root = rootOf(mod);
	mkdirSync(dirname(outBase(mod)), { recursive: true });
	const j = threadsFor(ready);
	const args = ['-j' + j, '-R', '/src', ...root.opts, '-o', `/lean/lib/lean/${relPath(mod)}.olean`, `/src/${relPath(mod)}.lean`];
	const t0 = Date.now();
	const worker = new Worker(THREAD, { stackSizeMb: 4 });
	running.set(mod, worker);
	const finish = (code, log) => {
		if (!running.has(mod)) return;
		running.delete(mod);
		worker.terminate();
		const secs = (Date.now() - t0) / 1000;
		appendFileSync(timesFile, `${mod}\t${secs.toFixed(1)}\t${code}\tj${j}\n`);
		if (code === 0 && existsSync(`${outBase(mod)}.olean`)) {
			done.add(mod);
			if (secs > 60) console.log(`ok ${mod} ${secs.toFixed(0)}s ${status()}`);
		} else {
			failed.add(mod);
			writeFileSync(join(LOGS, `${mod}.fail.log`), log);
			console.log(`FAIL ${mod} code=${code} ${secs.toFixed(0)}s ${status()}\n${log.slice(-1200)}`);
			// Everything that depends on it cannot be built.
			const q = [...dependents.get(mod)];
			while (q.length) {
				const d = q.pop();
				if (blocked.has(d)) continue;
				blocked.add(d);
				q.push(...dependents.get(d));
			}
		}
		pump();
	};
	worker.once('message', ({ code, log }) => finish(code, log));
	worker.once('error', (e) => finish(98, String(e?.stack ?? e)));
	worker.once('exit', (c) => finish(97, `worker exited (${c})`));
	// A substituted root (MATHLIB_ROOT) is compiled from its own directory, as /src/Mathlib.lean.
	const own = join(root.dir, `${relPath(mod)}.lean`);
	const srcDir = sourceOf(mod) === own ? root.dir : dirname(sourceOf(mod));
	worker.postMessage({ leanMjs: TOOL, wasmModule, srcDir, libDir: LIB, args, poolSize: 8 + j });
}

let lastReport = 0;
function pump() {
	const ready = [];
	for (const [m, deps] of graph) {
		if (done.has(m) || failed.has(m) || blocked.has(m) || running.has(m)) continue;
		if (deps.every((d) => done.has(d))) ready.push(m);
	}
	ready.sort((a, b) => rank(b) - rank(a));
	while (running.size < JOBS && ready.length) run(ready.shift(), ready.length);
	if (Date.now() - lastReport > 60000) {
		lastReport = Date.now();
		console.log(`progress ${status()} running=${running.size}`);
	}
	if (!running.size) {
		console.log(`finished ${status()} built=${done.size} failed=${failed.size} blocked=${blocked.size}`);
		process.exit(failed.size ? 1 : 0);
	}
}
// Stopped part-way: remove what the unfinished compiles may have half written.
for (const sig of ['SIGINT', 'SIGTERM']) {
	process.on(sig, () => {
		for (const mod of running.keys()) for (const ext of ['.olean', '.olean.private', '.olean.server', '.ir', '.ir.sig']) rmSync(`${outBase(mod)}${ext}`, { force: true });
		process.exit(130);
	});
}
status();
pump();
