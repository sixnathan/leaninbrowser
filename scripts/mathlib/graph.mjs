// The Mathlib build's module graph: source roots, header imports, and the closure of targets.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const WORK = resolve(HERE, '../../build/mathlib');
const PKG = join(WORK, 'mathlib4/.lake/packages');

export const CORE_OPTS = ['-Dinterpreter.prefer_native=false'];
export const MATHLIB_OPTS = ['-Dpp.unicode.fun=true', '-DautoImplicit=false', '-DmaxSynthPendingDepth=3'];
// Source root and extra options for each top-level module name.
export const ROOTS = {
	Std: { dir: join(WORK, 'lean4/src'), opts: CORE_OPTS },
	Lean: { dir: join(WORK, 'lean4/src'), opts: CORE_OPTS },
	Lake: { dir: join(WORK, 'lean4/src/lake'), opts: CORE_OPTS },
	Batteries: { dir: join(PKG, 'batteries'), opts: [] },
	Aesop: { dir: join(PKG, 'aesop'), opts: [] },
	Qq: { dir: join(PKG, 'Qq'), opts: [] },
	ProofWidgets: { dir: join(PKG, 'proofwidgets'), opts: [] },
	Plausible: { dir: join(PKG, 'plausible'), opts: [] },
	LeanSearchClient: { dir: join(PKG, 'LeanSearchClient'), opts: [] },
	ImportGraph: { dir: join(PKG, 'importGraph'), opts: [] },
	Cli: { dir: join(PKG, 'Cli'), opts: [] },
	Mathlib: { dir: join(WORK, 'mathlib4'), opts: MATHLIB_OPTS }
};
// Extra source roots from other projects: EXTRA_ROOTS=Name=/abs/dir[,Name=/abs/dir].
for (const spec of (process.env.EXTRA_ROOTS ?? '').split(',').filter(Boolean)) {
	const [name, dir] = spec.split('=');
	ROOTS[name] = { dir: resolve(dir), opts: [] };
}

export const rootOf = (mod) => ROOTS[mod.split('.')[0]];
export const relPath = (mod) => mod.split('.').map((p) => p.replace(/^«(.*)»$/, '$1')).join('/');
// MATHLIB_ROOT=file builds that file as the module `Mathlib` instead of Mathlib's own root, which
// imports everything (more than wasm32 can hold); scripts/mathlib/Mathlib.lean is the browser's.
const ROOT_OVERRIDE = process.env.MATHLIB_ROOT ? resolve(process.env.MATHLIB_ROOT) : null;
export const sourceOf = (mod) => (mod === 'Mathlib' && ROOT_OVERRIDE) || join(rootOf(mod).dir, `${relPath(mod)}.lean`);
// Targets for packing: with a substitute root, `Mathlib` still stands for every module.
export const packTargets = (targets) =>
	ROOT_OVERRIDE && targets.includes('Mathlib') ? [...new Set([...targets, ...importsOf(join(ROOTS.Mathlib.dir, 'Mathlib.lean'))])] : targets;

// The imports in a file's header: `[public] [meta] import [all] A.B`, after `module`/`prelude`.
export function importsOf(file) {
	const text = readFileSync(file, 'utf8');
	const out = [];
	let i = 0;
	const n = text.length;
	const skipSpaceAndComments = () => {
		for (;;) {
			while (i < n && /\s/.test(text[i])) i++;
			if (text.startsWith('--', i)) {
				while (i < n && text[i] !== '\n') i++;
			} else if (text.startsWith('/-', i)) {
				let depth = 0;
				do {
					if (text.startsWith('/-', i)) (depth++, (i += 2));
					else if (text.startsWith('-/', i)) (depth--, (i += 2));
					else i++;
				} while (depth > 0 && i < n);
			} else return;
		}
	};
	const word = () => {
		const m = /^[^\s()\[\]{},]+/.exec(text.slice(i, i + 300));
		return m ? m[0] : '';
	};
	for (;;) {
		skipSpaceAndComments();
		const w = word();
		if (w === 'module' || w === 'prelude') {
			i += w.length;
			continue;
		}
		let save = i;
		let k = w;
		const take = () => {
			i += k.length;
			skipSpaceAndComments();
			k = word();
		};
		if (k === 'public') take();
		if (k === 'meta') take();
		if (k !== 'import') {
			i = save;
			break;
		}
		take();
		if (k === 'all') take();
		if (!k) break;
		out.push(k);
		i += k.length;
	}
	return out;
}

// The module graph reachable from the targets (Init is prebuilt): module -> direct imports.
export function moduleGraph(targets) {
	const graph = new Map();
	const stack = [...targets];
	while (stack.length) {
		const mod = stack.pop();
		if (graph.has(mod) || mod === 'Init' || mod.startsWith('Init.')) continue;
		if (!rootOf(mod)) throw new Error(`no source root for ${mod}`);
		const file = sourceOf(mod);
		if (!existsSync(file)) throw new Error(`missing source ${file} for ${mod}`);
		const deps = importsOf(file).filter((d) => d !== 'Init' && !d.startsWith('Init.'));
		graph.set(mod, deps);
		stack.push(...deps);
	}
	return graph;
}
