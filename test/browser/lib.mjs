// Helpers for the browser suites: pages on the playground, editor access, and waiting until Lean
// has checked exactly what the editor shows.
export const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

export async function openPage(browser, url, settings = { keymap: 'default' }) {
	const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
	const errors = [];
	page.on('pageerror', (e) => errors.push(e.message));
	await page.goto(url);
	await page.evaluate((s) => localStorage.setItem('settings', JSON.stringify(s)), settings);
	await page.reload();
	await page.waitForSelector('.cm-content');
	await settled(page);
	page.errors = errors;
	return page;
}

export const setDoc = (page, text, cursor) =>
	page.evaluate(
		([t, c]) => {
			const v = window.__leanView;
			v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: t }, selection: { anchor: c ?? t.length } });
			v.focus();
		},
		[text, cursor]
	);
export const doc = (page) => page.evaluate(() => window.__leanView.state.doc.toString());
export const cursor = (page) => page.evaluate(() => window.__leanView.state.selection.main.head);
export const moveTo = (page, pos) => page.evaluate((p) => window.__leanView.dispatch({ selection: { anchor: p } }), pos);
export const diagnostics = (page) => page.evaluate(() => (window.__leanDiagnostics ?? []).map((d) => `${d.range.start.line}:${d.range.start.character} ${d.severity} ${d.message}`).sort());

// Lean has the editor's text, has finished checking it, and nothing is waiting (held edits,
// requests, a restart for new imports). Checked twice, a moment apart, past the restart pause.
export async function settled(page, timeout = 180000) {
	const deadline = Date.now() + timeout;
	const quiet = () =>
		page.evaluate(() => {
			const s = window.__lean;
			const text = window.__leanView?.state.doc.toString();
			return !!(s?.worker && s.text === text && s.version && window.__doneAt?.[s.version] !== undefined && s.inFlight === undefined && !s.held && !s.exclusive && s.pending.size === 0);
		});
	for (;;) {
		if (await quiet()) {
			await page.waitForTimeout(800);
			if (await quiet()) return true;
		}
		if (Date.now() > deadline) return false;
		await page.waitForTimeout(150);
	}
}

export function reporter(name) {
	let failures = 0;
	const check = (what, ok, extra = '') => {
		if (!ok) failures++;
		console.log(`${ok ? 'PASS' : 'FAIL'} [${name}] ${what}${extra ? ' — ' + extra : ''}`);
		return ok;
	};
	return { check, failures: () => failures };
}
