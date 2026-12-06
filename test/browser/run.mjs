// Runs the browser suites against the real wasm Lean.
// Usage: node test/browser/run.mjs [url] [--browsers=chromium,firefox,webkit]
//   [--suites=editor,imports,stress,fuzz,mathlib] [--rounds=N] [--ops=N] [--seed=N]
// Without a url it serves dist/ itself. The mathlib suite needs the Mathlib packs in the build.
import { chromium, firefox, webkit } from 'playwright';
import { serve } from '../../scripts/serve.mjs';
import editor from './editor.mjs';
import imports from './imports.mjs';
import stress from './stress.mjs';
import fuzz from './fuzz.mjs';
import mathlib from './mathlib.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? def;
let url = args.find((a) => a.startsWith('http'));
let server;
if (!url) {
	server = await serve(8799);
	url = 'http://localhost:8799/';
}
const SUITES = { editor, imports, stress, fuzz, mathlib };
const suites = opt('suites', 'editor,imports,stress,fuzz').split(',');
const engines = { chromium, firefox, webkit };
let failed = 0;
for (const name of opt('browsers', 'chromium').split(',')) {
	const browser = await engines[name].launch();
	console.log(`== ${name} ${browser.version()}`);
	for (const s of suites) {
		const t0 = Date.now();
		try {
			const n = await SUITES[s](browser, url, { rounds: Number(opt('rounds', 4)), ops: Number(opt('ops', 60)), seed: opt('seed') ? Number(opt('seed')) : undefined, mathlib: suites.includes('mathlib') });
			failed += n;
			console.log(`-- ${s}: ${n ? n + ' failed' : 'all passed'} (${Math.round((Date.now() - t0) / 1000)} s)`);
		} catch (e) {
			failed++;
			console.log(`-- ${s}: crashed: ${e.stack ?? e}`);
		}
	}
	await browser.close();
}
server?.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
