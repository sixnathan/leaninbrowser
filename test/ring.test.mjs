// The page -> worker ring buffer: bytes come out exactly as they went in, in order, across
// buffer wrap-around and across the 32-bit counter wrap (2^31 and 2^32 bytes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { RING_HEADER, RING_READ, RING_WRITE, createRing, readRing, writeRing } from '../src/ring.js';
import { SEED, rng } from './helpers.mjs';

const views = (ring) => [new Int32Array(ring, 0, RING_HEADER / 4), new Uint8Array(ring, RING_HEADER)];
const startAt = (ring, counter) => {
	const [ctl] = views(ring);
	ctl[RING_WRITE] = counter | 0;
	ctl[RING_READ] = counter | 0;
};
const free = (ring) => {
	const [ctl, buf] = views(ring);
	return buf.length - ((ctl[RING_WRITE] - ctl[RING_READ]) >>> 0);
};

// Interleaves writes (never more than fits, since nothing else would drain the ring here) and
// reads; everything read must be exactly what was written.
function interleave(ring, r, steps) {
	const [ctl, buf] = views(ring);
	const sent = [];
	const got = [];
	for (let s = 0; s < steps; s++) {
		if (r.chance(0.55)) {
			const n = r.int(0, free(ring));
			const data = r.bytes(n);
			writeRing(ring, data);
			sent.push(...data);
		} else {
			const out = readRing(ctl, buf);
			if (out) got.push(...out);
			else assert.equal(free(ring), buf.length, 'read nothing from a ring that is not empty');
		}
	}
	const rest = readRing(ctl, buf);
	if (rest) got.push(...rest);
	assert.equal(got.length, sent.length, `seed ${SEED}`);
	assert.deepEqual(Buffer.from(got), Buffer.from(sent), `seed ${SEED}`);
}

test('createRing only accepts powers of two below 2^31', () => {
	for (const ok of [1, 2, 16, 4 << 20, 2 ** 30]) assert.doesNotThrow(() => createRing(ok));
	for (const bad of [0, 3, 12, 1000, 2 ** 31, -8]) assert.throws(() => createRing(bad), RangeError);
});

test('random writes and reads come out in order (small rings, many wraps)', () => {
	const r = rng();
	for (let trial = 0; trial < 300; trial++) {
		const ring = createRing(2 ** r.int(0, 8));
		interleave(ring, r, 200);
	}
});

const COUNTER_STARTS = [0, 2 ** 31 - 1, 2 ** 31 - 7, -(2 ** 31), -1, -5, 2 ** 32 - 3, 123456789];
test('counters crossing 2^31 and 2^32 keep working', () => {
	const r = rng();
	for (const start of COUNTER_STARTS)
		for (const size of [1, 4, 16, 1024]) {
			const ring = createRing(size);
			startAt(ring, start);
			interleave(ring, r, 400);
		}
});

test('a full ring reports no free space and still drains exactly', () => {
	for (const start of COUNTER_STARTS) {
		const ring = createRing(16);
		startAt(ring, start);
		const [ctl, buf] = views(ring);
		const data = Uint8Array.from({ length: 16 }, (_, i) => i * 7);
		writeRing(ring, data);
		assert.equal(free(ring), 0);
		assert.deepEqual(readRing(ctl, buf), data);
		assert.equal(readRing(ctl, buf), null);
	}
});

// The ring as it was before the counter fix: it treated the Int32 counters as plain numbers.
function oldWrite(ring, data) {
	const [ctl, buf] = views(ring);
	const cap = buf.length;
	let off = 0;
	while (off < data.length) {
		const w = Atomics.load(ctl, RING_WRITE);
		const r = Atomics.load(ctl, RING_READ);
		const n = Math.min(cap - (w - r), data.length - off, cap - (w % cap));
		buf.set(data.subarray(off, off + n), w % cap);
		off += n;
		Atomics.store(ctl, RING_WRITE, w + n);
	}
}
test('the old ring breaks once 2^31 bytes have gone through (so these tests catch it)', () => {
	const ring = createRing(16);
	startAt(ring, 2 ** 31 - 4);
	assert.throws(() => {
		oldWrite(ring, new Uint8Array(8)); // crosses 2^31: the write counter reads back negative
		oldWrite(ring, new Uint8Array(4)); // negative index into the buffer
	}, RangeError);
});

// Two real threads sharing the ring, as page and worker do: the writer sends megabytes of
// varied messages through a tiny ring (so it is full most of the time and waits); the reader
// checks every byte. Counters start just below the 2^31 boundary.
test('two threads: megabytes through a 256-byte ring, across the counter wrap', async () => {
	for (const start of [2 ** 31 - 5000, -5000]) {
		const ring = createRing(256);
		startAt(ring, start);
		const [ctl, buf] = views(ring);
		const total = 3 << 20;
		const writer = new Worker(
			`
			const { workerData } = require('node:worker_threads');
			import(workerData.ring).then(({ writeRing }) => {
				let seed = workerData.seed >>> 0, sent = 0;
				const next = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24);
				while (sent < workerData.total) {
					const n = Math.min(1 + (next() * 37) % 4000, workerData.total - sent);
					const data = new Uint8Array(n);
					for (let i = 0; i < n; i++) data[i] = (sent + i) * 31 + (sent + i >> 8);
					writeRing(workerData.buffer, data);
					sent += n;
				}
			});
			`,
			{ eval: true, workerData: { buffer: ring, total, seed: SEED, ring: new URL('../src/ring.js', import.meta.url).href } }
		);
		const failed = new Promise((_, reject) => writer.on('error', reject));
		let got = 0;
		const deadline = Date.now() + 60000;
		while (got < total) {
			const out = readRing(ctl, buf);
			if (!out) {
				Atomics.wait(ctl, RING_WRITE, Atomics.load(ctl, RING_WRITE), 5);
				assert.ok(Date.now() < deadline, `stalled at ${got} of ${total} bytes`);
				await Promise.race([failed, Promise.resolve()]);
				continue;
			}
			for (let i = 0; i < out.length; i++) {
				const k = got + i;
				if (out[i] !== ((k * 31 + (k >> 8)) & 255)) assert.fail(`byte ${k}: got ${out[i]} (start ${start})`);
			}
			got += out.length;
		}
		assert.equal(got, total);
		await writer.terminate();
	}
});
