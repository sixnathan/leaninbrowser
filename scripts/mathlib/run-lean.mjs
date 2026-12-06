// Runs the wasm32 Lean under Node on host files.
// Usage: node run-lean.mjs <lean.mjs> <srcDir> <libDir> -- <lean args...>
// srcDir is mounted at /src (the working directory) and libDir at /lean/lib/lean, where the
// browser build looks for its library. Pass absolute /src and /lean paths.
import { pathToFileURL } from 'node:url';

import { resolve } from 'node:path';
const [leanMjsArg, srcArg, libArg, separator, ...args] = process.argv.slice(2);
const [leanMjs, srcDir, libDir] = [leanMjsArg, srcArg, libArg].map((p) => resolve(p ?? ''));
if (separator !== '--') {
	console.error('usage: run-lean.mjs <lean.mjs> <srcDir> <libDir> -- <lean args...>');
	process.exit(2);
}
process.chdir('/');
const { default: createLean } = await import(pathToFileURL(leanMjs).href);
let code = 0;
const lean = await createLean({
	noInitialRun: true,
	pthreadPoolSize: Number(process.env.LEAN_POOL || 8),
	preRun: [
		(m) => {
			m.FS.mkdir('/src');
			m.FS.mount(m.NODEFS, { root: srcDir }, '/src');
			m.FS.mkdirTree('/lean/bin');
			m.FS.mkdirTree('/lean/lib/lean');
			m.FS.mount(m.NODEFS, { root: libDir }, '/lean/lib/lean');
		}
	],
	print: (line) => process.stdout.write(`${line}\n`),
	printErr: (line) => process.stderr.write(`${line}\n`),
	onExit: (status) => (code = status)
});
lean.FS.chdir('/src');
try {
	code = lean.callMain(args);
} catch (error) {
	if (error?.name === 'ExitStatus') code = error.status;
	else {
		console.error(error);
		code = 99;
	}
}
process.exit(code);
