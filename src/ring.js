// Shared ring buffer layout: an Int32 header followed by the byte buffer.
// The two counters count bytes ever written and read. They live in Int32 slots, so they wrap
// every 4 GiB (and read back negative after 2 GiB): every use goes through the helpers below,
// which work modulo 2^32. The capacity must divide 2^32 (a power of two) and be under 2^31.
export const RING_HEADER = 16;
export const RING_WRITE = 0; // total bytes written, modulo 2^32
export const RING_READ = 1; // total bytes consumed, modulo 2^32
export const RING_DROP_LIBRARY = 2; // page sets 1 once imports are loaded; the worker then frees the files

export function createRing(bytes = 4 << 20) {
	if (bytes <= 0 || bytes >= 2 ** 31 || (bytes & (bytes - 1)) !== 0) throw new RangeError(`ring size ${bytes} is not a power of two below 2^31`);
	return new SharedArrayBuffer(RING_HEADER + bytes);
}

// Bytes waiting between the counters (never more than the capacity).
export const ringUsed = (w, r) => (w - r) >>> 0;
// Where a counter points in the buffer.
export const ringIndex = (counter, cap) => (counter >>> 0) % cap;

export function writeRing(ring, data) {
	const ctl = new Int32Array(ring, 0, RING_HEADER / 4);
	const buf = new Uint8Array(ring, RING_HEADER);
	const cap = buf.length;
	let off = 0;
	while (off < data.length) {
		const w = Atomics.load(ctl, RING_WRITE);
		const r = Atomics.load(ctl, RING_READ);
		const free = cap - ringUsed(w, r);
		if (free === 0) {
			// Only possible with a huge backlog; the worker drains it on its next read.
			Atomics.wait?.(ctl, RING_READ, r, 5);
			continue;
		}
		const at = ringIndex(w, cap);
		const n = Math.min(free, data.length - off, cap - at);
		buf.set(data.subarray(off, off + n), at);
		off += n;
		Atomics.store(ctl, RING_WRITE, (w + n) | 0);
		Atomics.notify(ctl, RING_WRITE);
	}
}

// Everything written so far and not yet read, or null if there is nothing.
export function readRing(ctl, buf) {
	const w = Atomics.load(ctl, RING_WRITE);
	const r = Atomics.load(ctl, RING_READ);
	const n = ringUsed(w, r);
	if (n === 0) return null;
	const cap = buf.length;
	const out = new Uint8Array(n);
	const start = ringIndex(r, cap);
	const first = Math.min(n, cap - start);
	out.set(buf.subarray(start, start + first), 0);
	if (first < n) out.set(buf.subarray(0, n - first), first);
	Atomics.store(ctl, RING_READ, w);
	Atomics.notify(ctl, RING_READ);
	return out;
}
