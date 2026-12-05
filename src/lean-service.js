// Downloads the Lean build once, then keeps one warmed-up worker on standby so each check only
// pays for elaboration. A newer edit terminates a check that is still running. At most one Lean
// instance is alive at a time: the next standby is only started once the running check ends.

async function readGzip(url, onBytes) {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
	const counted = res.body.pipeThrough(
		new TransformStream({
			transform(chunk, ctl) {
				onBytes(chunk.byteLength);
				ctl.enqueue(chunk);
			}
		})
	);
	return counted.pipeThrough(new DecompressionStream('gzip'));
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

export class LeanService {
	constructor({ base, workerUrl, onProgress, onState }) {
		this.base = new URL(base, location.href);
		this.workerUrl = workerUrl;
		this.onProgress = onProgress ?? (() => {});
		this.onState = onState ?? (() => {});
		this.standby = null;
		this.running = null;
		this.nextId = 1;
		this.timings = {};
	}

	async load() {
		const t0 = performance.now();
		const manifest = await (await fetch(new URL('manifest.json', this.base))).json();
		const lib = manifest.library;
		const total = manifest.wasm.bytes + lib.chunks.reduce((n, c) => n + c.bytes, 0);
		let received = 0;
		const tick = (n) => {
			received += n;
			this.onProgress(received, total);
		};

		const wasmStream = await readGzip(new URL(manifest.wasm.path, this.base), tick);
		const wasmPromise = WebAssembly.compileStreaming(
			new Response(wasmStream, { headers: { 'Content-Type': 'application/wasm' } })
		);

		const pack = new SharedArrayBuffer(lib.totalBytes);
		const view = new Uint8Array(pack);
		await Promise.all(
			lib.chunks.map(async (c) =>
				streamInto(await readGzip(new URL(c.path, this.base), tick), view, c.offset, c.uncompressedBytes)
			)
		);
		this.timings.download = performance.now() - t0;
		this.wasmModule = await wasmPromise;
		this.timings.compile = performance.now() - t0;
		this.pack = pack;
		this.files = lib.files;
		this.moduleUrl = new URL(manifest.module, this.base).href;
		this.lean = manifest.lean;
		this.standby = this.spawn();
		await this.standby.ready;
		this.timings.firstReady = performance.now() - t0;
		return this.timings;
	}

	spawn() {
		const worker = new Worker(this.workerUrl, { type: 'module', name: 'lean-check' });
		const slot = { worker, ready: null };
		slot.ready = new Promise((resolve, reject) => {
			worker.onmessage = ({ data }) => {
				if (data.type === 'ready') resolve(data.ms);
				else if (data.type === 'error') reject(new Error(data.error));
			};
			worker.onerror = (e) => reject(new Error(e.message || 'worker failed to start'));
		});
		slot.ready.catch(() => {});
		worker.postMessage({
			type: 'init',
			moduleUrl: this.moduleUrl,
			wasmModule: this.wasmModule,
			pack: this.pack,
			files: this.files
		});
		return slot;
	}

	cancelRunning() {
		if (!this.running) return;
		this.running.worker.terminate();
		this.running.reject(Object.assign(new Error('superseded'), { superseded: true }));
		this.running = null;
	}

	finish(worker) {
		worker.terminate();
		if (this.running?.worker === worker) this.running = null;
		if (!this.running && !this.standby) this.standby = this.spawn();
	}

	async check(source) {
		this.cancelRunning();
		const id = this.nextId++;
		this.latest = id;
		const slot = this.standby ?? this.spawn();
		this.standby = slot;
		this.onState('warming');
		const queued = performance.now();
		try {
			await slot.ready;
		} catch (error) {
			this.standby = this.spawn();
			throw error;
		}
		if (this.latest !== id) throw Object.assign(new Error('superseded'), { superseded: true });
		this.standby = null;
		this.onState('checking');
		const started = performance.now();
		return new Promise((resolve, reject) => {
			this.running = { worker: slot.worker, reject };
			slot.worker.onmessage = ({ data }) => {
				if (data.id !== id) return;
				this.finish(slot.worker);
				if (data.type === 'result') {
					resolve({ ...data, wait: started - queued, total: performance.now() - queued });
				} else reject(new Error(data.error));
			};
			slot.worker.onerror = (e) => {
				this.finish(slot.worker);
				reject(new Error(e.message || 'Lean worker crashed'));
			};
			slot.worker.postMessage({ type: 'check', id, source });
		});
	}
}
