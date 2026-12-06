// Changing a file's imports while it is open: Lean restarts with the right library files, edits
// made meanwhile are kept, and the results match what the text says.
import { openPage, reporter, setDoc, settled } from './lib.mjs';

const CASES = [
	['type a Std import at the top', 'def m : Std.HashMap Nat Nat := {}\n#eval m.size\n', (p) => p.keyboard.type('import Std.Data.HashMap\n', { delay: 50 }), (d) => /^0 \[/.test(d)],
	['edit the body while Lean restarts', 'example : 2 + 2 = 4 := rfl\n', async (p) => {
		await p.keyboard.type('import Std.Data.HashMap\n', { delay: 30 });
		await p.waitForTimeout(800);
		await p.evaluate(() => { const v = window.__leanView; v.dispatch({ changes: { from: v.state.doc.length, insert: 'example : 2 + 2 = 5 := rfl\n' } }); });
	}, (d) => /2 \+ 2 = 5|mismatch|decide/i.test(d) && !/does not exist/.test(d)],
	['remove an import', 'import Std.Data.HashMap\n\nexample : 1 = 1 := rfl\n', (p) => p.evaluate(() => window.__leanView.dispatch({ changes: { from: 0, to: 24, insert: '' } })), (d) => /Everything is looking good/.test(d)],
	['add prelude, then take it out', 'example : 1 = 1 := rfl\n', async (p) => {
		await p.keyboard.type('prelude\n', { delay: 40 });
		await p.waitForTimeout(1500);
		await p.evaluate(() => window.__leanView.dispatch({ changes: { from: 0, to: 8, insert: '' } }));
	}, (d) => /Everything is looking good/.test(d)],
	['clear the file and type over it', 'def foo := 1\n', async (p) => {
		await p.evaluate(() => window.__leanView.dispatch({ changes: { from: 0, to: window.__leanView.state.doc.length, insert: '' } }));
		await p.keyboard.type('def otherthing := 3\n#eval otherthing\n', { delay: 40 });
	}, (d) => /^3 \[/.test(d)],
	['import a module that does not exist', 'example : 1 = 1 := rfl\n', (p) => p.keyboard.type('import Nope.Nothing\n', { delay: 30 }), (d) => /unknown module|Nope/i.test(d)]
];

export default async function imports(browser, url, { mathlib = false } = {}) {
	const { check, failures } = reporter('imports');
	const cases = [...CASES];
	if (mathlib)
		cases.push(['type a Mathlib import, then use it', 'example (a b : ℤ) : (a + b)^2 = a^2 + 2*a*b + b^2 := by ring\n', (p) => p.keyboard.type('import Mathlib.Tactic.Ring\n\n', { delay: 50 }), (d) => /Everything is looking good/.test(d)]);
	for (const [name, start, act, ok] of cases) {
		const p = await openPage(browser, url);
		await setDoc(p, start, 0);
		await settled(p);
		await act(p);
		await p.waitForTimeout(1500);
		const done = await settled(p);
		const d = await p.$eval('#diagnostics', (e) => e.innerText.replace(/\s+/g, ' ').slice(0, 160));
		check(name, done && ok(d) && !p.errors.length, (done ? '' : 'never settled; ') + d + (p.errors.length ? ` [${p.errors[0]}]` : ''));
		await p.close();
	}
	return failures();
}
