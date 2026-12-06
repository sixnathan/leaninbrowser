// Bundles the page into dist/ and copies the Lean build under a versioned, immutable path.
import { build } from 'esbuild';
import { copyFile, link, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(ROOT, 'dist');
const lock = JSON.parse(await readFile(path.join(ROOT, 'lean.lock.json'), 'utf8'));
const leanDir = `lean/${lock.lean}-${lock.source.match(/[0-9a-f]{40}/)[0].slice(0, 8)}-lsp2`;

await rm(DIST, { recursive: true, force: true });
await mkdir(path.join(DIST, leanDir), { recursive: true });

for (const name of Object.keys(lock.files)) {
	await copyFile(path.join(ROOT, 'vendor', 'lean', name), path.join(DIST, leanDir, name));
}
// Patches to the Emscripten glue so Lean's language server can run on a thread that never
// returns to its event loop (ours blocks inside Lean's main for the page's whole life):
//  - a configurable pre-created thread pool: threads created later only start once the creating
//    thread returns to its event loop;
//  - finished threads report back through a shared queue the worker polls, instead of a
//    postMessage that would never be delivered, so their workers go back to the pool.
const leanMjs = path.join(DIST, leanDir, 'lean.mjs');
const PATCHES = [
	// Before growing the pool (a new nested Worker cannot start while Lean holds this thread),
	// hand back threads that have already finished, waiting briefly for one if needed.
	[
		'getNewWorker(){if(PThread.unusedWorkers.length==0){',
		'getNewWorker(){if(PThread.unusedWorkers.length==0&&Module["reclaimWorkers"])Module["reclaimWorkers"]();if(PThread.unusedWorkers.length==0){'
	],
	['var pthreadPoolSize=4;', 'var pthreadPoolSize=Module["pthreadPoolSize"]||4;'],
	['worker.postMessage({cmd:1,handlers,wasmMemory,wasmModule})', 'worker.postMessage({cmd:1,handlers,wasmMemory,wasmModule,cleanupQueue:Module["cleanupQueue"]})'],
	['if(cmd==1){let messageQueue=[];', 'if(cmd==1){globalThis.__cleanupQueue=msgData.cleanupQueue;let messageQueue=[];'],
	[
		'var cleanupThread=pthread_ptr=>{var worker=PThread.pthreads[pthread_ptr];PThread.returnWorkerToPool(worker)};',
		'var cleanupThread=pthread_ptr=>{var worker=PThread.pthreads[pthread_ptr];if(worker)PThread.returnWorkerToPool(worker)};Module["cleanupThread"]=cleanupThread;Module["getPThread"]=()=>PThread;'
	],
	[
		'function __emscripten_thread_cleanup(thread){thread>>>=0;if(!ENVIRONMENT_IS_PTHREAD)cleanupThread(thread);else postMessage({cmd:6,thread})}',
		'function __emscripten_thread_cleanup(thread){thread>>>=0;if(!ENVIRONMENT_IS_PTHREAD)cleanupThread(thread);else if(globalThis.__cleanupQueue){var q=new Int32Array(globalThis.__cleanupQueue);var i=Atomics.add(q,0,1);Atomics.store(q,1+i%(q.length-1),thread)}else postMessage({cmd:6,thread})}'
	]
];
let patched = await readFile(leanMjs, 'utf8');
for (const [from, to] of PATCHES) {
	if (patched.split(from).length !== 2) throw new Error(`lean.mjs patch did not apply: ${from.slice(0, 60)}`);
	patched = patched.replace(from, to);
}
await writeFile(leanMjs, patched);
const index = JSON.parse(await readFile(path.join(ROOT, 'vendor', 'lean', 'lean-init.index.json'), 'utf8'));
// Mathlib, packed by scripts/mathlib/pack.mjs, fetched only by files that import beyond Init.
const MATHLIB_OUT = path.join(ROOT, 'build', 'mathlib', 'out');
let mathlib;
if (existsSync(path.join(MATHLIB_OUT, 'library.json'))) {
	await mkdir(path.join(DIST, leanDir, 'mathlib'));
	for (const name of await readdir(MATHLIB_OUT)) {
		const from = path.join(MATHLIB_OUT, name);
		const to = path.join(DIST, leanDir, 'mathlib', name);
		await link(from, to).catch(() => copyFile(from, to));
	}
	mathlib = 'mathlib/library.json';
}
await writeFile(
	path.join(DIST, leanDir, 'manifest.json'),
	JSON.stringify({
		lean: lock.lean,
		module: 'lean.mjs',
		wasm: { path: 'lean.wasm.gz', bytes: lock.files['lean.wasm.gz'].bytes },
		library: {
			totalBytes: index.totalBytes,
			chunks: index.chunks.map(({ path, offset, bytes, uncompressedBytes }) => ({ path, offset, bytes, uncompressedBytes })),
			files: index.files.map(({ path, offset, bytes }) => [path, offset, bytes])
		},
		mathlib
	})
);

const result = await build({
	entryPoints: { app: 'src/main.js', 'lean-worker': 'src/lean-worker.js' },
	loader: { '.woff2': 'file', '.woff': 'file' },
	assetNames: 'assets/[name]-[hash]',
	publicPath: '/',
	outdir: DIST,
	bundle: true,
	format: 'esm',
	minify: true,
	sourcemap: true,
	target: ['chrome120', 'firefox120', 'safari17'],
	entryNames: '[name]-[hash]',
	metafile: true,
	define: { LEAN_BASE: JSON.stringify(`/${leanDir}/`) },
	absWorkingDir: ROOT
});
const outputs = Object.keys(result.metafile.outputs).map((p) => path.basename(p));
const app = outputs.find((p) => /^app-.*\.js$/.test(p));
const worker = outputs.find((p) => /^lean-worker-.*\.js$/.test(p));
const css = outputs.find((p) => /^app-.*\.css$/.test(p));

let html = await readFile(path.join(ROOT, 'src', 'index.html'), 'utf8');
html = html
	.replaceAll('%APP%', `/${app}`)
	.replaceAll('%CSS%', css ? `<link rel="stylesheet" href="/${css}">` : '')
	.replaceAll('%WORKER%', `/${worker}`)
	.replaceAll('%LEAN%', `/${leanDir}/`);
await writeFile(path.join(DIST, 'index.html'), html);
await copyFile(path.join(ROOT, 'src', 'lean-logo.svg'), path.join(DIST, 'lean-logo.svg'));

await writeFile(
	path.join(DIST, '_headers'),
	`/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  X-Content-Type-Options: nosniff

/lean/*
  Cache-Control: public, max-age=31536000, immutable

/app-*
  Cache-Control: public, max-age=31536000, immutable

/lean-worker-*
  Cache-Control: public, max-age=31536000, immutable

/assets/*
  Cache-Control: public, max-age=31536000, immutable
`
);
console.log('built', { app, worker, css, leanDir, mathlib: !!mathlib });
