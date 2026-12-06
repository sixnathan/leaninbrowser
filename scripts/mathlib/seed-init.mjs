// Unpacks the Init library the browser ships (vendor/lean packs) into a library directory, so
// everything built on top of it matches what the page loads.
// Usage: node seed-init.mjs <libDir>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';

const libDir = process.argv[2];
const vendor = new URL('../../vendor/lean/', import.meta.url);
const index = JSON.parse(readFileSync(new URL('lean-init.index.json', vendor)));
const pack = Buffer.alloc(index.totalBytes);
for (const c of index.chunks) gunzipSync(readFileSync(new URL(c.path, vendor))).copy(pack, c.offset);
for (const f of index.files) {
	const out = join(libDir, f.path);
	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(out, pack.subarray(f.offset, f.offset + f.bytes));
}
console.log(`unpacked ${index.files.length} files into ${libDir}`);
