// One Lean compile inside a worker thread, instantiated from a WebAssembly.Module the parent
// compiled once: every thread in the process shares its (optimised) machine code.
import { parentPort } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

parentPort.once('message', async ({ leanMjs, wasmModule, srcDir, libDir, args, poolSize }) => {
	const out = [];
	const keep = (line) => {
		out.push(line);
		if (out.length > 200) out.shift();
	};
	let code;
	try {
		const { default: createLean } = await import(pathToFileURL(leanMjs).href);
		const lean = await createLean({
			noInitialRun: true,
			pthreadPoolSize: poolSize,
			instantiateWasm(imports, done) {
				WebAssembly.instantiate(wasmModule, imports).then((instance) => done(instance, wasmModule));
				return {};
			},
			preRun: [
				(m) => {
					// Lean's Node startup changes into the host's working directory (a process can
					// chdir to / first; a worker thread cannot), so it has to exist here.
					m.FS.mkdirTree(process.cwd());
					m.FS.mkdir('/src');
					m.FS.mount(m.NODEFS, { root: srcDir }, '/src');
					m.FS.mkdirTree('/lean/bin');
					m.FS.mkdirTree('/lean/lib/lean');
					m.FS.mount(m.NODEFS, { root: libDir }, '/lean/lib/lean');
				}
			],
			print: keep,
			printErr: keep,
			onExit: (status) => (code ??= status)
		});
		lean.FS.chdir('/src');
		try {
			code = lean.callMain(args);
		} catch (error) {
			if (error?.name === 'ExitStatus') code = error.status;
			else throw error;
		}
	} catch (error) {
		keep(error?.errno !== undefined ? `file system error ${error.errno}` : String(error?.stack ?? error));
		code = 99;
	}
	parentPort.postMessage({ code, log: out.join('\n') });
});
