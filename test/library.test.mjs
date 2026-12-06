// Library files cut out of downloaded chunks (Init's chunks plus extra packs placed after them)
// come back byte for byte, wherever chunk and pack boundaries fall.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeLibrary, sliceChunks } from '../src/library.js';
import { SEED, rng } from './helpers.mjs';

// Files laid end to end and cut into chunks at random points (like Init's chunks), or packed
// into packs (like pack.mjs: whole files, a new pack once one is big enough).
function randomFiles(r, count, maxBytes) {
	return Array.from({ length: count }, (_, i) => ({ path: `F${i}.olean`, data: r.bytes(r.chance(0.1) ? 0 : r.int(1, maxBytes)) }));
}
function chunked(r, files) {
	const total = files.reduce((n, f) => n + f.data.length, 0);
	const all = new Uint8Array(total);
	const table = [];
	let at = 0;
	for (const f of files) {
		all.set(f.data, at);
		table.push([f.path, at, f.data.length]);
		at += f.data.length;
	}
	const cuts = new Set([0]);
	for (let i = r.int(0, 8); i > 0; i--) cuts.add(r.int(0, Math.max(0, total - 1)));
	const starts = [...cuts].sort((a, b) => a - b);
	const chunks = starts.map((s, i) => ({ offset: s, buffer: all.slice(s, starts[i + 1] ?? total).buffer }));
	return { chunks, table, total };
}
function packed(r, files, packBytes) {
	const packs = [];
	const extraFiles = [];
	let parts = [];
	let size = 0;
	let waiting = 0;
	const flush = () => {
		if (!waiting) return;
		const raw = new Uint8Array(size);
		let o = 0;
		for (const p of parts) (raw.set(p, o), (o += p.length));
		packs.push(raw);
		parts = [];
		size = 0;
		waiting = 0;
	};
	for (const f of files) {
		extraFiles.push([f.path, packs.length, size, f.data.length]);
		waiting++;
		parts.push(f.data);
		size += f.data.length;
		if (size >= packBytes) flush();
	}
	flush();
	return { packs, extraFiles };
}

test('slicing a chunked layout returns every file exactly', () => {
	const r = rng();
	for (let trial = 0; trial < 500; trial++) {
		const files = randomFiles(r, r.int(1, 30), 200);
		const { chunks, table } = chunked(r, files);
		for (const [i, [path, offset, bytes]] of table.entries()) {
			const got = sliceChunks(chunks, offset, bytes);
			assert.deepEqual(Buffer.from(got), Buffer.from(files[i].data), `seed ${SEED}, trial ${trial}, ${path}`);
		}
	}
});

test('a file inside one chunk is a view, not a copy', () => {
	const buffer = new Uint8Array([1, 2, 3, 4, 5, 6]).buffer;
	const got = sliceChunks([{ offset: 100, buffer }], 102, 3);
	assert.equal(got.buffer, buffer);
	assert.deepEqual([...got], [3, 4, 5]);
});

test('a file running past the chunks is an error, not garbage', () => {
	const chunks = [{ offset: 0, buffer: new ArrayBuffer(4) }, { offset: 4, buffer: new ArrayBuffer(4) }];
	assert.throws(() => sliceChunks(chunks, 6, 5), RangeError);
	assert.throws(() => sliceChunks([{ offset: 10, buffer: new ArrayBuffer(4) }], 2, 1), RangeError);
	// A gap between chunks must not be papered over.
	assert.throws(() => sliceChunks([{ offset: 0, buffer: new ArrayBuffer(4) }, { offset: 6, buffer: new ArrayBuffer(4) }], 2, 5), RangeError);
});

test('Init plus extra packs: placed after Init in order, every file exact', () => {
	const r = rng();
	for (let trial = 0; trial < 300; trial++) {
		const initFiles = randomFiles(r, r.int(1, 15), 300);
		const init = chunked(r, initFiles);
		const libFiles = randomFiles(r, r.int(1, 40), 300).map((f, i) => ({ ...f, path: `M${i}.olean` }));
		const { packs, extraFiles } = packed(r, libFiles, r.int(1, 900));
		// A file needs only some packs (the page skips packs its imports don't touch).
		const wanted = libFiles.map((f, i) => i).filter(() => r.chance(0.6));
		const files = wanted.map((i) => extraFiles[i]);
		const used = [...new Set(files.map((f) => f[1]))].sort((a, b) => a - b);
		const extra = { packs: used.map((index) => ({ index, uncompressedBytes: packs[index].length })), files };
		const lib = { totalBytes: init.total, files: init.table };
		const placed = placeLibrary(lib, extra);
		// Downloaded chunks: Init's, then each used pack at its placed offset.
		const chunks = [...init.chunks, ...placed.packs.map(({ pack, at }) => ({ offset: at, buffer: packs[pack.index].slice().buffer }))];
		const expected = new Map([...initFiles.map((f) => [f.path, f.data]), ...wanted.map((i) => [libFiles[i].path, libFiles[i].data])]);
		assert.equal(placed.files.length, expected.size);
		for (const [path, offset, bytes] of placed.files) {
			assert.deepEqual(Buffer.from(sliceChunks(chunks, offset, bytes)), Buffer.from(expected.get(path)), `seed ${SEED}, trial ${trial}, ${path}`);
		}
		// Packs sit back to back from the end of Init, in the order given.
		let at = init.total;
		for (const { pack, at: got } of placed.packs) {
			assert.equal(got, at);
			at += pack.uncompressedBytes;
		}
	}
});

test('no extra packs: just Init', () => {
	const lib = { totalBytes: 10, files: [['Init.olean', 0, 10]] };
	assert.deepEqual(placeLibrary(lib, null), { packs: [], files: lib.files });
});
