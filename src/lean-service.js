// Page side of the Lean language server: downloads the build, starts the worker, and speaks LSP
// to it through a shared ring buffer.
import { RING_DROP_LIBRARY, RING_HEADER, createRing, writeRing } from './ring.js';
import { headerKey, importsOf, isCore } from './header.js';
import { placeLibrary } from './library.js';

export const DOC_URI = 'file:///work/Main.lean';
// What the editor can do with Lean's answers (completion docs and code action edits on demand).
const CLIENT_CAPABILITIES = {
	textDocument: {
		hover: { contentFormat: ['markdown', 'plaintext'] },
		completion: { completionItem: { snippetSupport: false, documentationFormat: ['markdown', 'plaintext'], resolveSupport: { properties: ['documentation', 'detail'] } } },
		codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['', 'quickfix', 'refactor', 'source'] } }, resolveSupport: { properties: ['edit'] }, dataSupport: true },
		definition: { linkSupport: true }
	}
};
const params = new URLSearchParams(location.search);
const DEBUG = params.has('debug');
// Threads Lean can run at once. Finished threads are reclaimed on demand (see scripts/build.mjs),
// so this only has to cover Lean's peak concurrency; each one costs ~12 MB.
// Threads come from a pool of workers made up front (a wasm thread can't start a worker itself),
// and Lean blocks for good when it runs out. The server keeps several threads per open snapshot,
// so fast edits to a file of ~100 declarations exhausted 12 (each spare worker costs ~12 MB).
const POOL_SIZE = (DEBUG && Number(params.get('pool'))) || 24;
// With Mathlib, Lean keeps far more threads alive (it adds a worker whenever one blocks; `exact?`
// peaked at ~107), and each one's stack comes out of the 4 GB heap Mathlib already mostly fills.
// So: a bigger pool, and 1 MB thread stacks instead of 8 (wasm keeps most frames on the browser's
// own stack; Lean reports deep recursion as an error if one runs out).
const LIBRARY_POOL_SIZE = (DEBUG && Number(params.get('pool'))) || 128;
const LIBRARY_ARGS = ['--tstack=1024'];
// While Lean is still checking one version, newer text waits until it finishes, and then goes out
// as one change. Never two versions in flight: in the browser build, a check interrupted by a newer
// version can deadlock Lean (seen typing quickly at the end of a file of ~100 declarations).
// If Lean sends nothing at all for this long while something is outstanding, start a fresh one: now
// and then one of its threads dies (a stack overflow in incremental re-checking of long files) and
// the check never finishes. A slow command (a heavy tactic) is silent too until it is done, so
// each such restart doubles the wait, back to the start once a check finishes.
const STALL_MS = 8000;
// How long the header has to stay unchanged before Lean restarts with new imports.
const HEADER_PAUSE_MS = 600;
const MAX_STALL_MS = 64000;
// A file that crashes Lean every time (Safari's wasm does this to some proofs) would otherwise be
// restarted forever: after this many crashes this close together, wait for the next edit.
const MAX_CRASHES = 5;
const CRASH_WINDOW_MS = 30000;
// Elab.async=false: proofs are checked in line rather than as separate tasks, which on the
// browser's two worker threads is 3-9x faster (a file of 100 small theorems: 0.5 s, not 3.4 s).
const LEAN_ARGS = [
	'-j' + ((DEBUG && params.get('j')) || 2),
	'-Dserver.reportDelayMs=0',
	'-DElab.async=false',
	...(DEBUG ? params.getAll('D').map((d) => `-D${d}`) : []),
	...(DEBUG && params.get('tstack') ? [`--tstack=${params.get('tstack')}`] : []),
	'--worker'
];

// A download that receives nothing for this long is abandoned and tried again: now and then one of
// the parallel downloads stalls for good without failing.
const STALL_DOWNLOAD_MS = 8000;
const DOWNLOAD_ATTEMPTS = 3;

// Fetches a gzip file and hands its decompressed stream to `consume`, retrying a stalled or failed
// download from the start. `onBytes` sees compressed bytes; a retry takes back what it had counted.
async function withGzip(url, onBytes, consume, get = (u, signal) => fetch(u, { signal })) {
	for (let attempt = 1; ; attempt++) {
		const abort = new AbortController();
		let counted = 0;
		let timer;
		const poke = () => {
			clearTimeout(timer);
			timer = setTimeout(() => abort.abort(new Error(`download stalled: ${url}`)), STALL_DOWNLOAD_MS);
		};
		try {
			poke();
			const res = await get(url, abort.signal);
			if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
			const body = res.body.pipeThrough(
				new TransformStream({
					transform(chunk, ctl) {
						poke();
						counted += chunk.byteLength;
						onBytes(chunk.byteLength);
						ctl.enqueue(chunk);
					}
				}),
				{ signal: abort.signal }
			);
			return await consume(body.pipeThrough(new DecompressionStream('gzip')));
		} catch (error) {
			onBytes(-counted);
			if (attempt >= DOWNLOAD_ATTEMPTS) throw abort.signal.aborted ? abort.signal.reason : error;
			console.info(`retrying ${url}:`, abort.signal.aborted ? 'stalled' : error.message);
		} finally {
			clearTimeout(timer);
		}
	}
}

// Library packs are named by their contents, so a stored copy never goes stale. They are large,
// and browsers do not reliably keep large files in their ordinary HTTP cache.
const PACK_CACHE = 'lean-library-v1';
async function cachedFetch(url, signal) {
	const cache = await globalThis.caches?.open(PACK_CACHE).catch(() => null);
	const hit = await cache?.match(url);
	if (hit) return hit;
	const res = await fetch(url, { signal });
	if (res.ok && cache) {
		const [mine, stored] = res.body.tee();
		cache.put(url, new Response(stored, { headers: res.headers })).catch(() => {});
		return new Response(mine, { status: res.status, headers: res.headers });
	}
	return res;
}

async function streamInto(stream, target, offset, expected) {
	const reader = stream.getReader();
	let at = offset;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (at + value.byteLength > offset + expected) throw new Error('library chunk larger than expected');
		target.set(value, at);
		at += value.byteLength;
	}
	if (at - offset !== expected) throw new Error('library chunk shorter than expected');
}

const encoder = new TextEncoder();
const KEEP_LIBRARY = DEBUG && params.has('keeplib');

export class LeanServer {
	constructor({ base, workerUrl, onProgress, onDiagnostics, onProcessing, onLog, onRestart, onGiveUp }) {
		this.syncWaiters = [];
		this.stallMs = STALL_MS;
		this.idleWaiters = [];
		this.exclusive = 0;
		this.base = new URL(base, location.href);
		this.workerUrl = workerUrl;
		this.onProgress = onProgress ?? (() => {});
		this.onDiagnostics = onDiagnostics ?? (() => {});
		this.onProcessing = onProcessing ?? (() => {});
		this.onLog = onLog ?? (() => {});
		this.onRestart = onRestart ?? (() => {});
		this.onGiveUp = onGiveUp ?? (() => {});
		this.nextId = 1;
		this.pending = new Map();
		this.version = 0;
		this.sentAt = new Map();
		this.timings = {};
		this.generation = 0;
	}

	// The library packs (beyond Init) and files the text's imports need, or null for Init alone.
	async extraLibrary(manifest, text) {
		const wanted = importsOf(text).filter((m) => !isCore(m));
		if (!wanted.length || !manifest.mathlib) return null;
		const url = new URL(manifest.mathlib, this.base);
		this.libraryIndex ??= fetch(url).then((r) => {
			if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
			return r.json();
		});
		const index = await this.libraryIndex.catch((e) => {
			this.libraryIndex = undefined;
			throw e;
		});
		const seen = new Set();
		const stack = [...wanted];
		const packs = new Set();
		const files = [];
		while (stack.length) {
			const m = stack.pop();
			const entry = index.modules[m];
			// Unknown modules are left for Lean to report.
			if (seen.has(m) || !entry) continue;
			seen.add(m);
			stack.push(...entry.i);
			for (const f of entry.f) {
				packs.add(f[1]);
				files.push(f);
			}
		}
		if (!files.length) return null;
		return { packs: [...packs].sort((a, b) => a - b).map((i) => ({ ...index.packs[i], index: i, url: new URL(index.packs[i].path, url) })), files, modules: seen.size };
	}

	async download(text) {
		const t0 = performance.now();
		const manifest = this.manifest ?? (this.manifest = await (await fetch(new URL('manifest.json', this.base))).json());
		const lib = manifest.library;
		const extra = await this.extraLibrary(manifest, text);
		const extraBytes = extra ? extra.packs.reduce((n, p) => n + p.bytes, 0) : 0;
		const total = manifest.wasm.bytes + lib.chunks.reduce((n, c) => n + c.bytes, 0) + extraBytes;
		let received = 0;
		const tick = (n) => {
			received += n;
			this.onProgress(received, total, extra ? `Lean + ${extra.modules} modules` : 'Lean');
		};
		const wasmPromise = this.wasmModule
			? Promise.resolve(this.wasmModule)
			: withGzip(new URL(manifest.wasm.path, this.base), tick, (s) =>
					WebAssembly.compileStreaming(new Response(s, { headers: { 'Content-Type': 'application/wasm' } }))
				);
		// One ordinary buffer per chunk, transferred (not shared) to the worker, which frees them
		// outright once Lean has read the library.
		const fetchChunk = async (path, offset, size, get) => {
			const buffer = new ArrayBuffer(size);
			await withGzip(path, tick, (s) => streamInto(s, new Uint8Array(buffer), 0, size), get);
			return { offset, buffer };
		};
		const initChunks = lib.chunks.map((c) => fetchChunk(new URL(c.path, this.base), c.offset, c.uncompressedBytes));
		const { packs, files } = placeLibrary(lib, extra);
		const extraChunks = packs.map(({ pack, at }) => fetchChunk(pack.url, at, pack.uncompressedBytes, cachedFetch));
		const chunks = await Promise.all([...initChunks, ...extraChunks]);
		this.wasmModule = await wasmPromise;
		this.timings.download = performance.now() - t0;
		return { chunks, files, moduleUrl: new URL(manifest.module, this.base).href, lean: manifest.lean, poolSize: extra ? LIBRARY_POOL_SIZE : POOL_SIZE, args: extra ? [...LIBRARY_ARGS, ...LEAN_ARGS] : LEAN_ARGS };
	}

	async start(text) {
		const t0 = performance.now();
		// A later start (or a crash meanwhile) makes this one stale: it then shuts its worker down.
		const generation = ++this.generation;
		this.header = headerKey(text);
		const ring = createRing();
		this.ring = ring;
		this.libraryDropped = false;
		const worker = await this.launch(await this.download(text));
		if (generation !== this.generation) {
			worker.terminate();
			return;
		}
		this.listen(worker);
		this.worker = worker;
		this.timings.workerReady = performance.now() - t0;
		// `lean --worker` reads this but never answers it: not a pending request, or the watchdog would
		// take Lean's silence once it is idle for a hang.
		this.send({ id: this.nextId++, method: 'initialize', params: { processId: null, rootUri: null, capabilities: CLIENT_CAPABILITIES } });
		this.version = 1;
		this.inFlight = 1;
		this.held = false;
		this.sentAt.set(1, performance.now());
		this.lastHeard = performance.now();
		clearInterval(this.watchdog);
		this.watchdog = setInterval(() => this.checkStall(), 1000);
		this.notify('textDocument/didOpen', { textDocument: { uri: DOC_URI, languageId: 'lean4', version: 1, text } });
		// Edits made while Lean was starting follow the opened text.
		const latest = this.text ?? text;
		this.text = text;
		if (latest !== text) this.change(latest);
	}

	// Only the current worker is heard: a crash shows up as an exit and as error events, and a
	// replaced worker may still have messages on the way; each of those would start another Lean.
	// (Nothing here refers to the downloaded library, so the handlers don't keep it alive.)
	listen(worker) {
		worker.onmessage = ({ data }) => {
			if (worker === this.worker) this.handleWorker(data);
		};
		worker.onerror = (e) => {
			if (worker === this.worker) this.crashed(e.message || 'Lean worker crashed');
		};
	}

	launch(bundle) {
		const worker = new Worker(this.workerUrl, { type: 'module', name: 'lean-server' });
		const init = { type: 'init', ...bundle, wasmModule: this.wasmModule, ring: this.ring, debug: DEBUG };
		this.lean = bundle.lean;
		const transfer = bundle.chunks.map((c) => c.buffer);
		return new Promise((resolve, reject) => {
			worker.onmessage = ({ data }) => {
				if (data.type === 'ready') resolve(worker);
				else this.handleWorker(data, reject);
			};
			worker.onerror = (e) => reject(new Error(e.message || 'Lean worker failed to start'));
			worker.postMessage(init, transfer);
		});
	}

	handleWorker(data, reject) {
		if (data.type === 'lsp') {
			if (DEBUG) console.debug('lean →', data.text.slice(0, 300));
			this.receive(JSON.parse(data.text));
		}
		else if (data.type === 'log') this.onLog(data.text);
		else if (data.type === 'library-dropped') this.libraryDropped = true;
		else if (data.type === 'exit') {
			if (reject) reject(new Error(`Lean exited: ${data.code}`));
			else this.crashed(`Lean exited (${data.code})`);
		}
	}

	crashed(reason) {
		this.generation++;
		clearInterval(this.watchdog);
		for (const resolve of this.syncWaiters.splice(0)) resolve();
		for (const resolve of this.idleWaiters.splice(0)) resolve();
		this.exclusive = 0;
		this.worker?.terminate();
		this.worker = null;
		for (const { reject } of this.pending.values()) reject(new Error(reason));
		this.pending.clear();
		this.onRestart(reason);
		if (reason !== 'the imports changed') {
			const now = performance.now();
			this.crashes = (this.crashes ?? []).filter((t) => now - t < CRASH_WINDOW_MS).concat(now);
			if (this.crashes.length >= MAX_CRASHES) {
				this.crashes = [];
				this.gaveUp = true;
				this.inFlight = undefined;
				this.held = false;
				this.onGiveUp(reason);
				return;
			}
		}
		const text = this.text;
		this.start(text).catch((e) => this.onLog(`restart failed: ${e.message}`));
	}

	send(msg) {
		if (DEBUG) console.debug('→ lean', JSON.stringify(msg).slice(0, 200));
		const body = encoder.encode(JSON.stringify({ jsonrpc: '2.0', ...msg }));
		const head = encoder.encode(`Content-Length: ${body.length}\r\n\r\n`);
		const all = new Uint8Array(head.length + body.length);
		all.set(head);
		all.set(body, head.length);
		writeRing(this.ring, all);
	}

	notify(method, params) {
		this.send({ method, params });
	}

	// With a signal, the caller can give up on the request: Lean is told to stop working on it.
	request(method, params, signal) {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.send({ id, method, params });
			signal?.addEventListener(
				'abort',
				() => {
					if (!this.pending.delete(id)) return;
					this.notify('$/cancelRequest', { id });
					reject(new DOMException('cancelled', 'AbortError'));
				},
				{ once: true }
			);
		});
	}

	receive(msg) {
		this.lastHeard = performance.now();
		if (msg.id !== undefined && msg.method === undefined) {
			const p = this.pending.get(msg.id);
			if (!p) return;
			this.pending.delete(msg.id);
			if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
			else p.resolve(msg.result);
			return;
		}
		if (msg.id !== undefined) {
			// Server-to-client requests (refresh hints and the like): acknowledge them.
			this.send({ id: msg.id, result: null });
			return;
		}
		const p = msg.params;
		if (msg.method === 'textDocument/publishDiagnostics') {
			// Lean went back for a library file after the page let go of them: start afresh.
			if (this.libraryDropped && p.diagnostics.some((d) => /^object file '.*' of module \S+ does not exist/.test(d.message))) {
				this.crashed('Lean needed its library files again');
				return;
			}
			this.onDiagnostics(p.diagnostics, p.version, this.elapsed(p.version));
		} else if (msg.method === '$/lean/fileProgress') {
			const done = p.processing.length === 0;
			const v = p.textDocument.version;
			if (done && v >= (this.inFlight ?? Infinity)) {
				this.inFlight = undefined;
				this.stallMs = STALL_MS;
				this.flushHeld();
			}
			this.onProcessing(p.processing, v, done, this.elapsed(v));
			if (done && !this.libraryDropped && !KEEP_LIBRARY) this.dropLibrary();
		}
	}

	checkStall() {
		const waiting = this.inFlight !== undefined || this.pending.size > 0;
		if (waiting && this.worker && performance.now() - this.lastHeard > this.stallMs) {
			clearInterval(this.watchdog);
			this.stallMs = Math.min(this.stallMs * 2, MAX_STALL_MS);
			this.crashed('Lean stopped responding');
		}
	}

	dropLibrary() {
		Atomics.store(new Int32Array(this.ring, 0, RING_HEADER / 4), RING_DROP_LIBRARY, 1);
		// The worker only looks at the flag when it next waits for input: nudge it.
		this.notify('$/cancelRequest', { id: -1 });
	}

	elapsed(version) {
		const t = this.sentAt.get(version);
		return t === undefined ? null : performance.now() - t;
	}

	change(text) {
		if (text === this.text) return;
		this.text = text;
		if (!this.worker) {
			// start() sends it; after repeated crashes, an edit is what tries again.
			if (this.gaveUp) {
				this.gaveUp = false;
				this.start(text).catch((e) => this.onLog(`restart failed: ${e.message}`));
			}
			return;
		}
		// New imports need their library files, which only a fresh Lean gets: restart once typing
		// the header pauses. (Left to itself, Lean re-imports in place, from files that are gone.)
		if (headerKey(text) !== this.header) {
			this.restartForImports();
			return;
		}
		if (this.inFlight !== undefined || this.exclusive) {
			this.held = true;
			return;
		}
		this.sendChange();
	}

	// Restart once the header has stayed the same for a moment (each keystroke of an import line
	// would otherwise start a Lean).
	restartForImports() {
		clearTimeout(this.restartTimer);
		this.restartTimer = setTimeout(() => {
			if (this.worker && headerKey(this.text) !== this.header) this.crashed('the imports changed');
		}, HEADER_PAUSE_MS);
	}

	flushHeld() {
		if (this.held && !this.exclusive) {
			this.held = false;
			// A held edit may since have changed the imports: that text goes to a fresh Lean instead.
			if (headerKey(this.text) !== this.header) this.restartForImports();
			else this.sendChange();
		}
		if (!this.held) for (const resolve of this.syncWaiters.splice(0)) resolve();
		if (this.inFlight === undefined && !this.held && !this.exclusive) for (const resolve of this.idleWaiters.splice(0)) resolve();
	}

	// Resolves when Lean has the latest text and has finished checking it.
	idle() {
		if (this.inFlight === undefined && !this.held && !this.exclusive) return Promise.resolve();
		return new Promise((resolve) => this.idleWaiters.push(resolve));
	}

	// Lean does one thing at a time: a request waiting on a check that is still running can deadlock
	// the browser build (seen with goal and completion requests while typing in a file of ~100
	// declarations). So requests wait until Lean is idle, and edits wait while requests are out.
	// An abandoned request is cancelled; the hold ends when Lean acknowledges that.
	async exclusiveRequest(method, params, signal) {
		await this.idle();
		if (signal?.aborted || !this.worker) throw new DOMException('cancelled', 'AbortError');
		const id = this.nextId++;
		this.exclusive++;
		const answer = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
		this.send({ id, method, params });
		const cancel = () => this.notify('$/cancelRequest', { id });
		signal?.addEventListener('abort', cancel, { once: true });
		try {
			const result = await answer;
			if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
			return result;
		} finally {
			signal?.removeEventListener('abort', cancel);
			this.exclusive = Math.max(0, this.exclusive - 1);
			if (this.worker) this.flushHeld();
		}
	}

	// Resolves once Lean has been sent the editor's latest text (at once, unless a change is
	// waiting for the current check to finish). Requests about that text go out after it.
	synced() {
		return this.held ? new Promise((resolve) => this.syncWaiters.push(resolve)) : Promise.resolve();
	}

	sendChange() {
		const version = ++this.version;
		this.inFlight = version;
		this.sentAt.set(version, performance.now());
		this.sentAt.delete(version - 50);
		this.notify('textDocument/didChange', {
			textDocument: { uri: DOC_URI, version },
			contentChanges: [{ text: this.text }]
		});
	}

	// The version the editor's latest text will get once it is sent.
	get pendingVersion() {
		return this.held ? this.version + 1 : this.version;
	}

	get uri() {
		return DOC_URI;
	}

	position(line, character) {
		return { textDocument: { uri: DOC_URI }, position: { line, character } };
	}

	goals(line, character) {
		return this.exclusiveRequest('$/lean/plainGoal', this.position(line, character));
	}

	termGoal(line, character) {
		return this.exclusiveRequest('$/lean/plainTermGoal', this.position(line, character));
	}

	hover(line, character, signal) {
		return this.exclusiveRequest('textDocument/hover', this.position(line, character), signal);
	}

	// Requests about the text as the editor has it now: after any held-back edit has gone out.
	completion(line, character, signal) {
		return this.exclusiveRequest('textDocument/completion', this.position(line, character), signal);
	}

	resolveCompletion(item, signal) {
		return this.exclusiveRequest('completionItem/resolve', item, signal);
	}

	definition(line, character) {
		return this.exclusiveRequest('textDocument/definition', this.position(line, character));
	}

	codeActions(range, diagnostics) {
		return this.exclusiveRequest('textDocument/codeAction', { textDocument: { uri: DOC_URI }, range, context: { diagnostics, triggerKind: 1 } });
	}

	resolveCodeAction(action) {
		return this.exclusiveRequest('codeAction/resolve', action);
	}
}
