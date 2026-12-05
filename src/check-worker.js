// One Lean instance per worker. The worker warms up (instantiate + mount library), runs exactly
// one check, then is thrown away: the Lean runtime cannot be re-entered after main returns.

let lean;
let output = [];

async function init({ moduleUrl, wasmModule, pack, files }) {
	const { default: createLean } = await import(moduleUrl);
	lean = await createLean({
		noInitialRun: true,
		locateFile: (p) => new URL(p, moduleUrl).href,
		instantiateWasm(imports, done) {
			WebAssembly.instantiate(wasmModule, imports).then((instance) => done(instance, wasmModule));
			return {};
		},
		print: (line) => output.push(line),
		printErr: (line) => output.push(line)
	});
	const { FS } = lean;
	FS.mkdirTree('/lean/bin');
	const made = new Set();
	for (const [file, offset, bytes] of files) {
		const target = `/lean/lib/lean/${file}`;
		const dir = target.slice(0, target.lastIndexOf('/'));
		if (!made.has(dir)) {
			FS.mkdirTree(dir);
			made.add(dir);
		}
		FS.writeFile(target, new Uint8Array(pack, offset, bytes), { canOwn: true });
	}
	FS.mkdirTree('/work');
	FS.chdir('/work');
}

function parse(lines) {
	const messages = [];
	const stdout = [];
	for (const line of lines) {
		if (line.startsWith('{')) {
			try {
				const m = JSON.parse(line);
				if (m && typeof m.data === 'string' && m.pos) {
					messages.push({
						severity: m.severity,
						data: m.data,
						caption: m.caption,
						kind: m.kind,
						pos: m.pos,
						endPos: m.endPos ?? null
					});
					continue;
				}
			} catch {}
		}
		stdout.push(line);
	}
	return { messages, stdout: stdout.join('\n') };
}

function check(source) {
	output = [];
	lean.FS.writeFile('/work/Main.lean', source);
	const started = performance.now();
	let exitCode;
	let crash = null;
	try {
		exitCode = lean.callMain(['-j1', '--json', '/work/Main.lean']);
	} catch (error) {
		if (error?.name === 'ExitStatus') exitCode = error.status;
		else crash = String(error?.message ?? error);
	}
	const ms = performance.now() - started;
	return { ...parse(output), exitCode, crash, ms };
}

self.onmessage = async ({ data }) => {
	try {
		if (data.type === 'init') {
			const t = performance.now();
			await init(data);
			self.postMessage({ type: 'ready', ms: performance.now() - t });
		} else if (data.type === 'check') {
			self.postMessage({ type: 'result', id: data.id, ...check(data.source) });
		}
	} catch (error) {
		self.postMessage({ type: 'error', id: data.id, error: String(error?.stack ?? error) });
	}
};
