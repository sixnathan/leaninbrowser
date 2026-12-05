// Serves dist/ with the same isolation headers the production site sends.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'dist');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.gz': 'application/gzip', '.map': 'application/json', '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2' };
const port = Number(process.env.PORT || 8788);

export function serve(p = port) {
	const server = createServer(async (req, res) => {
		let file;
		try {
			file = path.join(DIST, decodeURIComponent(new URL(req.url, 'http://x').pathname));
		} catch {
			return res.writeHead(400).end();
		}
		if (!file.startsWith(DIST)) return res.writeHead(403).end();
		try {
			if ((await stat(file)).isDirectory()) file = path.join(file, 'index.html');
			const body = await readFile(file);
			res.writeHead(200, {
				'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
				'Cross-Origin-Opener-Policy': 'same-origin',
				'Cross-Origin-Embedder-Policy': 'require-corp',
				'Cross-Origin-Resource-Policy': 'same-origin',
				'Cache-Control': 'no-cache'
			});
			res.end(body);
		} catch {
			res.writeHead(404).end('not found');
		}
	});
	return new Promise((resolve) => server.listen(p, () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	await serve();
	console.log(`http://localhost:${port}`);
}
