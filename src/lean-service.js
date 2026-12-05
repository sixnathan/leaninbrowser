// Page side of the Lean language server: downloads the build, starts the worker, and speaks LSP
// to it through a shared ring buffer.
import { RING_DROP_LIBRARY, RING_HEADER, createRing, writeRing } from './ring.js';

export const DOC_URI = 'file:///work/Main.lean';
const params = new URLSearchParams(location.search);
const DEBUG = params.has('debug');
// Threads Lean can run at once. Finished threads are reclaimed on demand (see scripts/build.mjs),
// so this only has to cover Lean's peak concurrency; each one costs ~12 MB.
const POOL_SIZE = (DEBUG && Number(params.get('pool'))) || 12;
// While Lean is still checking one version, newer text waits for it to finish (or for this long),
// so cancelled checks cannot pile up and use up the thread pool.
const MAX_HOLD_MS = 250;
// If Lean sends nothing at all for this long while a check is outstanding, start a fresh one.
const STALL_MS = 8000;
const LEAN_ARGS = ['-j' + ((DEBUG && params.get('j')) || 2), '-Dserver.reportDelayMs=0', '--worker'];

// A download that receives nothing for this long is abandoned and tried again: now and then one of
// the parallel downloads stalls for good without failing.
const STALL_DOWNLOAD_MS = 8000;
const DOWNLOAD_ATTEMPTS = 3;

// Fetches a gzip file and hands its decompressed stream to `consume`, retrying a stalled or failed
// download from the start. `onBytes` sees compressed bytes; a retry takes back what it had counted.
async function withGzip(url, onBytes, consume) {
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
			const res = await fetch(url, { signal: abort.signal });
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
	constructor({ base, workerUrl, onProgress, onDiagnostics, onProcessing, onLog, onRestart }) {
		this.base = new URL(base, location.href);
		this.workerUrl = workerUrl;
		this.onProgress = onProgress ?? (() => {});
		this.onDiagnostics = onDiagnostics ?? (() => {});
		this.onProcessing = onProcessing ?? (() => {});
		this.onLog = onLog ?? (() => {});
		this.onRestart = onRestart ?? (() => {});
		this.nextId = 1;
		this.pending = new Map();
		this.version = 0;
		this.sentAt = new Map();
		this.timings = {};
		this.onWorkerMessage = ({ data }) => this.handleWorker(data);
		this.onWorkerError = (e) => this.crashed(e.message || 'Lean worker crashed');
	}

	async download() {
		const t0 = performance.now();
		const manifest = this.manifest ?? (this.manifest = await (await fetch(new URL('manifest.json', this.base))).json());
		const lib = manifest.library;
		const total = manifest.wasm.bytes + lib.chunks.reduce((n, c) => n + c.bytes, 0);
		let received = 0;
		const tick = (n) => {
			received += n;
			this.onProgress(received, total);
		};
		const wasmPromise = this.wasmModule
			? Promise.resolve(this.wasmModule)
			: withGzip(new URL(manifest.wasm.path, this.base), tick, (s) =>
					WebAssembly.compileStreaming(new Response(s, { headers: { 'Content-Type': 'application/wasm' } }))
				);
		// One ordinary buffer per chunk, transferred (not shared) to the worker, which frees them
		// outright once Lean has read the library.
		const chunks = await Promise.all(
			lib.chunks.map(async (c) => {
				const buffer = new ArrayBuffer(c.uncompressedBytes);
				await withGzip(new URL(c.path, this.base), tick, (s) => streamInto(s, new Uint8Array(buffer), 0, c.uncompressedBytes));
				return { offset: c.offset, buffer };
			})
		);
		this.wasmModule = await wasmPromise;
		this.timings.download = performance.now() - t0;
		return { chunks, files: lib.files, moduleUrl: new URL(manifest.module, this.base).href, lean: manifest.lean };
	}

	async start(text) {
		const t0 = performance.now();
		this.ring = createRing();
		this.libraryDropped = false;
		const worker = await this.launch(await this.download());
		// Long-lived handlers are bound methods, not closures, so nothing keeps the downloaded
		// library alive on this side once the worker has it.
		worker.onmessage = this.onWorkerMessage;
		worker.onerror = this.onWorkerError;
		this.worker = worker;
		this.timings.workerReady = performance.now() - t0;
		this.request('initialize', { processId: null, rootUri: null, capabilities: {} }).catch(() => {});
		this.version = 1;
		this.inFlight = 1;
		this.held = false;
		this.sentAt.set(1, performance.now());
		this.lastHeard = performance.now();
		clearInterval(this.watchdog);
		this.watchdog = setInterval(() => this.checkStall(), 1000);
		this.notify('textDocument/didOpen', { textDocument: { uri: DOC_URI, languageId: 'lean4', version: 1, text } });
		this.text = text;
	}

	launch(bundle) {
		const worker = new Worker(this.workerUrl, { type: 'module', name: 'lean-server' });
		const init = { type: 'init', ...bundle, wasmModule: this.wasmModule, ring: this.ring, args: LEAN_ARGS, poolSize: POOL_SIZE, debug: DEBUG };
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
		clearInterval(this.watchdog);
		clearTimeout(this.holdTimer);
		this.holdTimer = undefined;
		this.worker?.terminate();
		this.worker = null;
		for (const { reject } of this.pending.values()) reject(new Error(reason));
		this.pending.clear();
		this.onRestart(reason);
		// Lean's worker exits on purpose when the file header changes; start a fresh one.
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

	request(method, params) {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.send({ id, method, params });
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
			this.onDiagnostics(p.diagnostics, p.version, this.elapsed(p.version));
		} else if (msg.method === '$/lean/fileProgress') {
			const done = p.processing.length === 0;
			const v = p.textDocument.version;
			if (done && v >= (this.inFlight ?? Infinity)) {
				this.inFlight = undefined;
				if (this.held) this.flushHeld();
			}
			this.onProcessing(p.processing, v, done, this.elapsed(v));
			if (done && !this.libraryDropped && !KEEP_LIBRARY) this.dropLibrary();
		}
	}

	checkStall() {
		const waiting = this.inFlight !== undefined || this.pending.size > 0;
		if (waiting && this.worker && performance.now() - this.lastHeard > STALL_MS) {
			clearInterval(this.watchdog);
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
		if (!this.worker || text === this.text) return;
		this.text = text;
		if (this.inFlight !== undefined) {
			this.held = true;
			this.holdTimer ??= setTimeout(() => this.flushHeld(), MAX_HOLD_MS);
			return;
		}
		this.sendChange();
	}

	flushHeld() {
		clearTimeout(this.holdTimer);
		this.holdTimer = undefined;
		if (!this.held) return;
		this.held = false;
		this.sendChange();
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

	position(line, character) {
		return { textDocument: { uri: DOC_URI }, position: { line, character } };
	}

	goals(line, character) {
		return this.request('$/lean/plainGoal', this.position(line, character));
	}

	termGoal(line, character) {
		return this.request('$/lean/plainTermGoal', this.position(line, character));
	}

	hover(line, character) {
		return this.request('textDocument/hover', this.position(line, character));
	}
}
