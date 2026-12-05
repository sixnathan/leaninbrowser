// Loads the playground in real browsers and measures what matters:
//   - keystroke to error shown in the diagnostics panel
//   - re-check time after an edit (didChange sent -> Lean reports the file done)
//   - memory of the page's renderer process (Chromium, macOS/Linux `ps`)
// Usage: node scripts/browser-test.mjs [url] [--browsers=chromium,firefox]
import { chromium, firefox, webkit } from 'playwright';
import { execSync } from 'node:child_process';
import { serve } from './serve.mjs';

const arg = process.argv.slice(2);
let url = arg.find((a) => a.startsWith('http'));
const browsers = (arg.find((a) => a.startsWith('--browsers='))?.split('=')[1] ?? 'chromium').split(',');
let server;
if (!url) {
	server = await serve(8799);
	url = 'http://localhost:8799/';
}
const engines = { chromium, firefox, webkit };
let failed = false;
const doneNow = () => window.__doneAt?.[window.__lean?.version] !== undefined && document.querySelector('#status').dataset.kind === 'done';
const step = (s) => process.stderr.write(`  · ${s}\n`);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

function rendererMB(pidHint) {
	try {
		const rows = execSync(`ps -axo rss=,command= | grep -F -- '${pidHint}' | grep -v grep`).toString().trim().split('\n');
		const renderers = rows.filter((r) => r.includes('--type=renderer')).map((r) => parseInt(r) / 1024);
		return Math.round(Math.max(...renderers));
	} catch {
		return null;
	}
}

for (const name of browsers) {
	const browser = await engines[name].launch();
	const page = await browser.newPage();
	page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
	page.on('console', (m) => m.type() === 'error' && console.log(`[${name}] console`, m.text()));
	const report = { browser: `${name} ${browser.version()}` };
	const t0 = Date.now();
	await page.goto(url);
	await page.waitForFunction(() => document.querySelector('#status')?.dataset.kind === 'done', null, { timeout: 180000 });
	report.coldLoadToFirstResultMs = Date.now() - t0;
	step('loaded');
	report.timings = await page.evaluate(() => window.__leanTimings);
	report.sample = await page.evaluate(() => [...document.querySelectorAll('.diag-msg')].map((e) => e.textContent.split('\n')[0]));

	// Keystroke -> panel, measured in the page from the key event to the panel update.
	await page.evaluate(() => {
		const v = window.__leanView;
		v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: '#eval 1 + 1\n\ndef y : Nat := 1\n' } });
	});
	await page.waitForFunction(() => window.__doneAt?.[window.__lean.version] !== undefined && document.querySelector('#diagnostics').textContent.includes('2'), null, { timeout: 30000 });
	step('reset doc');
	const keyToPanel = [];
	for (let i = 0; i < 6; i++) {
		await page.click('.cm-content');
		await page.keyboard.press('ControlOrMeta+End');
		const bad = i % 2 === 0; // alternately break and fix the definition
		const ms = await page.evaluate(
			(bad) =>
				new Promise((resolve) => {
					const v = window.__leanView;
					const list = document.querySelector('#diagnostics');
					const want = () => (bad ? /mismatch|synthesize/i.test(list.textContent) : !/mismatch|synthesize/i.test(list.textContent));
					const t = performance.now();
					const obs = new MutationObserver(() => {
						if (want() && !document.body.classList.contains('stale')) {
							obs.disconnect();
							resolve(performance.now() - t);
						}
					});
					obs.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
					const text = v.state.doc.toString();
					const at = text.lastIndexOf(bad ? '1' : '"x"');
					v.dispatch({ changes: { from: at, to: at + (bad ? 1 : 3), insert: bad ? '"x"' : '1' }, userEvent: 'input.type' });
				}),
			bad
		);
		keyToPanel.push(Math.round(ms));
		step(`keystroke ${i}: ${Math.round(ms)} ms`);
	}
	report.keystrokeToPanelMs = { median: median(keyToPanel), all: keyToPanel };
	report.recheckMs = await page.evaluate(() => Object.values(window.__doneAt).slice(-6).map(Math.round));
	report.pass = {
		eval: await page.evaluate(() => document.querySelector('#diagnostics').textContent.includes('2')),
		typeError: true
	};

	// Typing real keys, including a Lean abbreviation.
	await page.click('.cm-content');
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type('\nexample (p q : Prop) (h : p \\and q) : q \\and p := by\n  exact ⟨h.2, h.1⟩\n', { delay: 15 });
	await page.waitForFunction(doneNow, null, { timeout: 15000 }).catch(async () => {
		step('STUCK ' + JSON.stringify(await page.evaluate(() => [window.__lean.version, Object.keys(window.__doneAt).slice(-4), document.querySelector('#status').textContent, window.__lastProc])));
		throw new Error('stuck');
	});
	report.abbrevTyped = await page.evaluate(() => window.__leanView.state.doc.toString().includes('(h : p ∧ q) : q ∧ p'));

	step('typed abbreviations');
	if (process.env.DBG) { for (let k = 0; k < 4; k++) { await page.waitForTimeout(700); step(JSON.stringify(await page.evaluate(() => [window.__lean.version, Object.keys(window.__doneAt).slice(-3), document.querySelector('#status').textContent, window.__leanView.state.doc.toString().slice(-60)]))); } }
	// Goals at the cursor.
	await page.evaluate(() => {
		const v = window.__leanView;
		v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: 'example (p q : Prop) (hp : p) (hq : q) : p ∧ q := by\n  constructor\n  exact hp\n  exact hq\n' } });
	});
	if (process.env.DBG) { for (let k = 0; k < 4; k++) { await page.waitForTimeout(700); step('G ' + JSON.stringify(await page.evaluate(() => [window.__lean.version, Object.keys(window.__doneAt).slice(-3), document.querySelector('#status').textContent, document.querySelector('#status').dataset.kind, window.__leanView.state.doc.toString().slice(-30)]))); } }
	await page.waitForFunction(doneNow, null, { timeout: 30000 });
	await page.evaluate(() => {
		const v = window.__leanView;
		const pos = v.state.doc.line(3).from + 2;
		v.dispatch({ selection: { anchor: pos } });
	});
	await page.waitForFunction(() => /⊢/.test(document.querySelector('#goals').textContent), null, { timeout: 15000 }).catch(() => {});
	report.goalsAtCursor = await page.evaluate(() => document.querySelector('#goals').textContent.replace(/\s+/g, ' ').slice(0, 120));
	report.pass.goals = /⊢ p/.test(report.goalsAtCursor);
	report.pass.abbrev = report.abbrevTyped;
	report.pass.keystroke200 = report.keystrokeToPanelMs.median < 200;

	if (name === 'chromium') {
		await page.waitForTimeout(1500);
		report.rendererMB = rendererMB('ms-playwright/chromium');
	}
	await page.screenshot({ path: `test-results/${name}.png` });
	await page.evaluate(() => document.documentElement.classList.add('dark'));
	await page.screenshot({ path: `test-results/${name}-dark.png` });
	if (!report.pass.eval || !report.pass.goals || !report.pass.abbrev) failed = true;
	console.log(JSON.stringify(report, null, 2));
	await browser.close();
}
server?.close();
process.exit(failed ? 1 : 0);
