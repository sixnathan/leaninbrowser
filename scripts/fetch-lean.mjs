// Downloads the pinned Lean WASM build into vendor/lean and verifies every file against lean.lock.json.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const lock = JSON.parse(await readFile(path.join(ROOT, 'lean.lock.json'), 'utf8'));
const out = path.join(ROOT, 'vendor', 'lean');
await mkdir(out, { recursive: true });

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function ensure(name, { bytes, sha256: want }) {
	const target = path.join(out, name);
	try {
		const have = await readFile(target);
		if (have.length === bytes && sha256(have) === want) return 'cached';
	} catch {}
	const res = await fetch(lock.source + name);
	if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
	const data = Buffer.from(await res.arrayBuffer());
	if (data.length !== bytes || sha256(data) !== want) throw new Error(`${name}: size or hash mismatch`);
	await writeFile(target, data);
	return 'downloaded';
}

const results = await Promise.all(
	Object.entries(lock.files).map(async ([name, pin]) => [name, await ensure(name, pin)])
);
for (const [name, state] of results) console.log(`${state.padEnd(10)} ${name}`);
