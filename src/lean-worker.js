// Runs one long-lived `lean --worker` (Lean's per-file language server) inside this web worker.
//
// Lean reads stdin from one of its own threads, and Emscripten forwards that read to this
// worker's thread. While we wait for input here, every other call Lean's threads forward to us
// (file reads, stdout writes) would queue behind the wait, so the wait loop drains the Emscripten
// mailbox itself. Input arrives through a shared ring buffer because this thread never returns to
// its event loop once Lean is running.

import { RING_DROP_LIBRARY, RING_HEADER, RING_READ, RING_WRITE } from './ring.js';

let lean;
let DEBUG = false;
let cleanupQueue;
let cleanupRead = 0;
let mailbox;
let ringCtl;
let ringData;
let input = new Uint8Array(0);
let inputPos = 0;
let inRead = false;
let activity = 0;
let lastSeenActive = 0;
const FILLER = (() => {
	const body = '{"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":-1}}';
	return new TextEncoder().encode(`Content-Length: ${body.length}\r\n\r\n${body}`);
})();
let libraryFiles = null;
let libraryBuffers = [];
const RECLAIM_WAIT_MS = 100;

// Lean copies every library file into its own heap while importing; after that the in-memory
// file system copy is dead weight.
function maybeDropLibrary() {
	if (!libraryFiles || Atomics.load(ringCtl, RING_DROP_LIBRARY) !== 1) return;
	for (const [file] of libraryFiles) {
		try {
			lean.FS.unlink(`/lean/lib/lean/${file}`);
		} catch {}
	}
	libraryFiles = null;
	// This thread never gets to collect garbage while Lean runs, so free the bytes directly:
	// transfer(0) detaches each buffer and releases its memory at once.
	for (const buf of libraryBuffers) {
		if (buf.transfer) buf.transfer(0);
		else self.postMessage({ type: 'discard' }, [buf]);
	}
	if (DEBUG) self.postMessage({ type: 'log', text: `dropped library: ${libraryBuffers.length} buffers, ${libraryBuffers.reduce((n, b) => n + b.byteLength, 0)} bytes left, transfer=${!!ArrayBuffer.prototype.transfer}` });
	libraryBuffers = [];
	self.postMessage({ type: 'library-dropped' });
}

function pullRing() {
	const w = Atomics.load(ringCtl, RING_WRITE);
	const r = Atomics.load(ringCtl, RING_READ);
	if (w === r) return false;
	const cap = ringData.length;
	const n = w - r;
	const out = new Uint8Array(n);
	const start = r % cap;
	const first = Math.min(n, cap - start);
	out.set(ringData.subarray(start, start + first), 0);
	if (first < n) out.set(ringData.subarray(0, n - first), first);
	Atomics.store(ringCtl, RING_READ, w);
	Atomics.notify(ringCtl, RING_READ);
	input = out;
	inputPos = 0;
	return true;
}

// Return finished threads' workers to the pool (see the cleanupQueue patch in scripts/build.mjs).
function reapThreads() {
	const q = cleanupQueue;
	while (cleanupRead < Atomics.load(q, 0)) {
		const slot = 1 + (cleanupRead % (q.length - 1));
		const thread = Atomics.exchange(q, slot, 0);
		if (thread === 0) return; // claimed but not written yet
		lean.cleanupThread(thread);
		cleanupRead++;
		activity++;
	}
}

// Called by the patched glue when Lean starts a thread and the pool looks empty.
const waitCell = new Int32Array(new SharedArrayBuffer(4));
function reclaimWorkers() {
	const pt = lean.getPThread();
	const until = performance.now() + RECLAIM_WAIT_MS;
	for (;;) {
		reapThreads();
		if (pt.unusedWorkers.length || performance.now() > until) break;
		Atomics.wait(waitCell, 0, 0, 0.2);
	}
	if (!pt.unusedWorkers.length) self.postMessage({ type: 'log', text: 'thread pool exhausted' });
}

function stdin() {
	if (inputPos < input.length) {
		inRead = true;
		return input[inputPos++];
	}
	// End this read() with what we already handed over, so Lean acts on it right away.
	if (inRead) {
		inRead = false;
		return undefined;
	}
	const entered = performance.now();
	let lastActive = entered;
	for (;;) {
		if (self.__dbg !== undefined && performance.now() - self.__dbg > 1000) {
			self.__dbg = performance.now();
			try {
				const pt = lean.getPThread?.();
				self.__peak = Math.max(self.__peak ?? 0, Object.keys(pt?.pthreads ?? {}).length);
				self.postMessage({ type: 'log', text: `heartbeat wasmMB=${Math.round((self.__mem?.buffer.byteLength ?? 0) / 1048576)} unused=${pt?.unusedWorkers.length} running=${Object.keys(pt?.pthreads ?? {}).length} peak=${self.__peak} reaped=${cleanupRead} openFds=${lean.FS.streams.filter(Boolean).length} libFds=${lean.FS.streams.filter((x) => x?.path?.startsWith('/lean/lib')).length}` });
			} catch (e) {
				self.postMessage({ type: 'log', text: `heartbeat error ${e}` });
			}
		}
		maybeDropLibrary();
		if (pullRing()) break;
		const before = activity;
		mailbox();
		reapThreads();
		const now = performance.now();
		if (activity !== before) lastActive = now;
		// Some forwarded calls can only run once this read returns, so never hold it for long:
		// hand Lean a no-op message instead. Short while Lean is busy, longer once it is idle.
		const quietFor = now - lastSeenActive;
		if (now - entered > (quietFor < 1000 ? 4 : 30)) {
			input = FILLER;
			inputPos = 0;
			break;
		}
		if (activity !== before) {
			lastSeenActive = now;
			continue;
		}
		// Lean's threads issue their next forwarded call within microseconds of the last one, and
		// nothing wakes a sleeping wait when they do, so keep polling for a moment before napping.
		if (now - lastActive < 2) continue;
		const w = Atomics.load(ringCtl, RING_WRITE);
		Atomics.wait(ringCtl, RING_WRITE, w, 1);
	}
	inRead = true;
	return input[inputPos++];
}

// LSP framing of Lean's stdout: "Content-Length: N\r\n\r\n" + N bytes of JSON.
const decoder = new TextDecoder();
let header = '';
let body = null;
let got = 0;
function stdout(byte) {
	activity++;
	if (body === null) {
		header += String.fromCharCode(byte);
		if (header.endsWith('\r\n\r\n')) {
			const n = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1] ?? 0);
			header = '';
			body = new Uint8Array(n);
			got = 0;
		}
		return;
	}
	body[got++] = byte;
	if (got === body.length) {
		self.postMessage({ type: 'lsp', text: decoder.decode(body) });
		body = null;
	}
}

let errLine = [];
function stderr(byte) {
	activity++;
	if (byte === 10) {
		self.postMessage({ type: 'log', text: decoder.decode(new Uint8Array(errLine)) });
		errLine = [];
	} else errLine.push(byte);
}

function countActivity(FS) {
	for (const name of ['open', 'close', 'read', 'write', 'stat', 'lstat', 'llseek', 'mmap', 'readdir']) {
		const original = FS[name];
		FS[name] = function (...args) {
			activity++;
			return original.apply(this, args);
		};
	}
}

// A file's bytes as a view into its chunk, or a copy when it spans two chunks.
function sliceLibrary(chunks, offset, bytes) {
	const i = chunks.findLastIndex((c) => c.offset <= offset);
	const c = chunks[i];
	if (offset + bytes <= c.offset + c.buffer.byteLength) return new Uint8Array(c.buffer, offset - c.offset, bytes);
	const out = new Uint8Array(bytes);
	let at = 0;
	for (let j = i; at < bytes; j++) {
		const from = offset + at - chunks[j].offset;
		const part = new Uint8Array(chunks[j].buffer, from, Math.min(bytes - at, chunks[j].buffer.byteLength - from));
		out.set(part, at);
		at += part.length;
	}
	libraryBuffers.push(out.buffer);
	return out;
}

// Everything that references the library buffer lives in setup(), which returns before Lean's
// main starts; init() itself never returns, so anything it holds stays alive for good.
async function setup(data) {
	const { moduleUrl, wasmModule, chunks, files, ring, poolSize } = data;
	ringCtl = new Int32Array(ring, 0, RING_HEADER / 4);
	ringData = new Uint8Array(ring, RING_HEADER);
	cleanupQueue = new Int32Array(new SharedArrayBuffer(4 * 1024));
	const { default: createLean } = await import(moduleUrl);
	lean = await createLean({
		cleanupQueue: cleanupQueue.buffer,
		reclaimWorkers,
		noInitialRun: true,
		pthreadPoolSize: poolSize,
		locateFile: (p) => new URL(p, moduleUrl).href,
		instantiateWasm(imports, done) {
			self.__mem = Object.values(imports).flatMap((ns) => Object.values(ns)).find((v) => v instanceof WebAssembly.Memory);
			WebAssembly.instantiate(wasmModule, imports).then((instance) => {
				mailbox = instance.exports._emscripten_check_mailbox;
				done(instance, wasmModule);
			});
			return {};
		},
		stdin,
		stdout,
		stderr
	});
	const { FS } = lean;
	FS.mkdirTree('/lean/bin');
	const made = new Set();
	libraryBuffers = chunks.map((c) => c.buffer);
	for (const [file, offset, bytes] of files) {
		const target = `/lean/lib/lean/${file}`;
		const dir = target.slice(0, target.lastIndexOf('/'));
		if (!made.has(dir)) {
			FS.mkdirTree(dir);
			made.add(dir);
		}
		FS.writeFile(target, sliceLibrary(chunks, offset, bytes), { canOwn: true });
	}
	FS.mkdirTree('/work');
	FS.chdir('/work');
	libraryFiles = files.map(([file]) => [file]);
	countActivity(FS);
}

async function init(data) {
	await setup(data);
	const args = data.args;
	for (const key of Object.keys(data)) delete data[key];
	if (DEBUG) self.__dbg = 0;
	self.postMessage({ type: 'ready' });
	// Lean's main never returns. Start it from a fresh task rather than inside the handler of the
	// message that carried the library: a message whose handling never finishes stays alive, and
	// with it the shared library buffer it brought (~280 MB).
	setTimeout(() => runMain(args), 0);
}

function runMain(args) {
	let code;
	try {
		code = lean.callMain(args);
	} catch (error) {
		code = error?.name === 'ExitStatus' ? error.status : String(error?.message ?? error);
	}
	self.postMessage({ type: 'exit', code });
}

self.onmessage = (event) => {
	const data = event.data;
	if (data.type === 'init') {
		DEBUG = !!data.debug;
		init(data).catch((error) => self.postMessage({ type: 'exit', code: String(error?.stack ?? error) }));
	}
};
