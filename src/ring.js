// Shared ring buffer layout: an Int32 header followed by the byte buffer.
export const RING_HEADER = 16;
export const RING_WRITE = 0; // total bytes written (wraps at 2^31, compared by difference)
export const RING_READ = 1; // total bytes consumed
export const RING_DROP_LIBRARY = 2; // page sets 1 once imports are loaded; the worker then frees the files

export function createRing(bytes = 4 << 20) {
	return new SharedArrayBuffer(RING_HEADER + bytes);
}

export function writeRing(ring, data) {
	const ctl = new Int32Array(ring, 0, RING_HEADER / 4);
	const buf = new Uint8Array(ring, RING_HEADER);
	const cap = buf.length;
	let off = 0;
	while (off < data.length) {
		const w = Atomics.load(ctl, RING_WRITE);
		const r = Atomics.load(ctl, RING_READ);
		const free = cap - (w - r);
		if (free === 0) {
			// Only possible with a huge backlog; the worker drains it on its next read.
			Atomics.wait?.(ctl, RING_READ, r, 5);
			continue;
		}
		const n = Math.min(free, data.length - off, cap - (w % cap));
		buf.set(data.subarray(off, off + n), w % cap);
		off += n;
		Atomics.store(ctl, RING_WRITE, w + n);
		Atomics.notify(ctl, RING_WRITE);
	}
}
