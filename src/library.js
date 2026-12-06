// Where library files live in the downloaded bytes. Init's chunks come first; extra packs (in pack
// order) follow it in the same address space, so the worker treats them all alike.

// The offset each extra pack starts at, and the file table for Init plus the extra files
// ([path, offset, bytes], offsets in that one address space).
export function placeLibrary(lib, extra) {
	if (!extra) return { packs: [], files: lib.files };
	const base = new Map();
	const packs = [];
	let at = lib.totalBytes;
	for (const p of extra.packs) {
		base.set(p.index, at);
		packs.push({ pack: p, at });
		at += p.uncompressedBytes;
	}
	const files = lib.files.concat(extra.files.map(([path, pack, offset, bytes]) => [path, base.get(pack) + offset, bytes]));
	return { packs, files };
}

// A file's bytes from chunks ({offset, buffer}, sorted by offset): a view into its chunk, or a
// copy when it spans several.
export function sliceChunks(chunks, offset, bytes) {
	const i = chunks.findLastIndex((c) => c.offset <= offset);
	if (i < 0) throw new RangeError(`no chunk holds offset ${offset}`);
	const c = chunks[i];
	if (offset + bytes <= c.offset + c.buffer.byteLength) return new Uint8Array(c.buffer, offset - c.offset, bytes);
	const out = new Uint8Array(bytes);
	let at = 0;
	for (let j = i; at < bytes; j++) {
		if (j >= chunks.length || (j > i && chunks[j].offset !== offset + at)) throw new RangeError(`file at ${offset} (+${bytes}) runs past the chunks`);
		const from = offset + at - chunks[j].offset;
		const part = new Uint8Array(chunks[j].buffer, from, Math.min(bytes - at, chunks[j].buffer.byteLength - from));
		out.set(part, at);
		at += part.length;
	}
	return out;
}
