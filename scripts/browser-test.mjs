// Loads the page in real browsers, checks #eval output and a type error, and prints timings.
// Usage: node scripts/browser-test.mjs [url] [--browsers=chromium,firefox]
import { chromium, firefox, webkit } from 'playwright';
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
const SMALL = [
	['eval', '#eval 1 + 1\n', (r) => r.messages.some((m) => m.data === '2')],
	['type error', 'def x : Nat := "hi"\n', (r) => r.messages.some((m) => m.severity === 'error' && /mismatch/i.test(m.data))],
	['tactic proof', 'theorem t (a b : Nat) : a + b = b + a := by omega\n#check t\n', (r) => !r.messages.some((m) => m.severity === 'error')]
];
let failed = false;

for (const name of browsers) {
	const browser = await engines[name].launch();
	const page = await browser.newPage();
	page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
	page.on('console', (m) => m.type() === 'error' && console.log(`[${name}] console`, m.text()));
	const report = { browser: `${name} ${browser.version()}` };
	const t0 = Date.now();
	await page.goto(url);
	await page.waitForFunction(() => window.__leanTimings, null, { timeout: 180000 });
	report.coldLoadMs = Date.now() - t0;
	report.loadBreakdown = await page.evaluate(() => window.__leanTimings);
	await page.waitForSelector('#timing:not(:empty)', { timeout: 60000 });
	report.sampleStatus = await page.textContent('#status');
	for (const [label, src, ok] of SMALL) {
		const times = [];
		let r;
		for (let i = 0; i < 3; i++) {
			r = await page.evaluate(async (src) => {
				return await window.__leanService().check(src);
			}, src);
			times.push(Math.round(r.total));
		}
		const pass = ok(r);
		if (!pass) failed = true;
		report[label] = { pass, msTotal: times, leanMs: Math.round(r.ms), messages: r.messages.map((m) => `${m.severity}: ${m.data.split('\n')[0]}`) };
	}
	// UI path: type into the editor and wait for the panel to show the error.
	await page.evaluate(() => {
		const v = window.__leanView;
		v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: '#eval 1 + 1\n' } });
	});
	await page.waitForFunction(() => document.querySelector('#messages')?.textContent.includes('2') && !document.body.classList.contains('stale'), null, { timeout: 30000 });
	const typed = Date.now();
	await page.click('.cm-content');
	await page.keyboard.press('End');
	await page.keyboard.press('ControlOrMeta+End');
	await page.keyboard.type('def y : Nat := "oops"');
	await page.waitForFunction(() => /mismatch/i.test(document.querySelector('#messages')?.textContent ?? '') && !document.body.classList.contains('stale'), null, { timeout: 30000 });
	report.keystrokeToErrorMs = Date.now() - typed;
	if (name === 'chromium') {
		report.memoryMB = await page.evaluate(async () => {
			try {
				const m = await performance.measureUserAgentSpecificMemory();
				return Math.round(m.bytes / 1048576);
			} catch (e) {
				return `n/a (${e.message})`;
			}
		});
	}
	const t1 = Date.now();
	await page.reload();
	await page.waitForFunction(() => window.__leanTimings, null, { timeout: 180000 });
	report.warmLoadMs = Date.now() - t1;
	await page.waitForFunction(() => document.querySelector('#timing')?.textContent && !document.body.classList.contains('stale') && document.querySelector('#messages .msg'), null, { timeout: 60000 });
	await page.click('.cm-line >> nth=13');
	await page.waitForTimeout(200);
	await page.screenshot({ path: `test-results/${name}.png` });
	console.log(JSON.stringify(report, null, 2));
	await browser.close();
}
server?.close();
process.exit(failed ? 1 : 0);
