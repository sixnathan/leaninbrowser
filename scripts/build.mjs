// Bundles the page into dist/ and copies the Lean build under a versioned, immutable path.
import { build } from 'esbuild';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(ROOT, 'dist');
const lock = JSON.parse(await readFile(path.join(ROOT, 'lean.lock.json'), 'utf8'));
const leanDir = `lean/${lock.lean}-${lock.source.match(/[0-9a-f]{40}/)[0].slice(0, 8)}`;

await rm(DIST, { recursive: true, force: true });
await mkdir(path.join(DIST, leanDir), { recursive: true });

for (const name of Object.keys(lock.files)) {
	await copyFile(path.join(ROOT, 'vendor', 'lean', name), path.join(DIST, leanDir, name));
}
const index = JSON.parse(await readFile(path.join(ROOT, 'vendor', 'lean', 'lean-init.index.json'), 'utf8'));
await writeFile(
	path.join(DIST, leanDir, 'manifest.json'),
	JSON.stringify({
		lean: lock.lean,
		module: 'lean.mjs',
		wasm: { path: 'lean.wasm.gz', bytes: lock.files['lean.wasm.gz'].bytes },
		library: {
			totalBytes: index.totalBytes,
			chunks: index.chunks.map(({ path, offset, bytes, uncompressedBytes }) => ({ path, offset, bytes, uncompressedBytes })),
			files: index.files.map(({ path, offset, bytes }) => [path, offset, bytes])
		}
	})
);

const result = await build({
	entryPoints: { app: 'src/main.js', 'check-worker': 'src/check-worker.js' },
	outdir: DIST,
	bundle: true,
	format: 'esm',
	minify: true,
	sourcemap: true,
	target: ['chrome120', 'firefox120', 'safari17'],
	entryNames: '[name]-[hash]',
	metafile: true,
	define: { LEAN_BASE: JSON.stringify(`/${leanDir}/`) },
	absWorkingDir: ROOT
});
const outputs = Object.keys(result.metafile.outputs).map((p) => path.basename(p));
const app = outputs.find((p) => /^app-.*\.js$/.test(p));
const worker = outputs.find((p) => /^check-worker-.*\.js$/.test(p));
const css = outputs.find((p) => /^app-.*\.css$/.test(p));

let html = await readFile(path.join(ROOT, 'src', 'index.html'), 'utf8');
html = html
	.replaceAll('%APP%', `/${app}`)
	.replaceAll('%CSS%', css ? `<link rel="stylesheet" href="/${css}">` : '')
	.replaceAll('%WORKER%', `/${worker}`)
	.replaceAll('%LEAN%', `/${leanDir}/`);
await writeFile(path.join(DIST, 'index.html'), html);

await writeFile(
	path.join(DIST, '_headers'),
	`/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  X-Content-Type-Options: nosniff

/lean/*
  Cache-Control: public, max-age=31536000, immutable

/app-*
  Cache-Control: public, max-age=31536000, immutable

/check-worker-*
  Cache-Control: public, max-age=31536000, immutable
`
);
console.log('built', { app, worker, css, leanDir });
