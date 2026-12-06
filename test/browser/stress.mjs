// Fast typing into files of 100-300 declarations (the cases that used to hang Lean), and typing
// with pauses that let completion and goal requests interleave with checks.
import { openPage, reporter, setDoc, settled } from './lib.mjs';

const big = (n) => Array.from({ length: n }, (_, i) => `theorem t${i} (a b : Nat) : a + b = b + a := by\n  omega\n`).join('\n');
const CASES = [
	['fast typing at the end', 100, (p) => p.keyboard.type('\nexample : 1 = 1 := rfl', { delay: 15 })],
	['fast typing at the end', 100, (p) => p.keyboard.type('\nexample : 1 = 1 := rfl', { delay: 15 })],
	['fast typing at the end', 200, (p) => p.keyboard.type('\nexample : 1 = 1 := rfl\nexample : 2 = 2 := by simp', { delay: 15 })],
	['fast typing in the middle', 100, async (p) => { await p.evaluate(() => window.__leanView.dispatch({ selection: { anchor: 2000 } })); await p.keyboard.type('\nexample : 1 = 1 := rfl\n', { delay: 15 }); }],
	['typing with pauses (completion, goals)', 100, async (p) => { for (const w of ['\nexample : Nat := Nat.su', 'cc 1', '\nexample : 3 = 3 := rf', 'l']) { await p.keyboard.type(w, { delay: 20 }); await p.waitForTimeout(700); } }],
	['typing at the start of a long file', 150, async (p) => { await p.evaluate(() => window.__leanView.dispatch({ selection: { anchor: 0 } })); await p.keyboard.type('-- a comment at the top\n', { delay: 15 }); }]
];

export default async function stress(browser, url) {
	const { check, failures } = reporter('stress');
	for (const [name, n, act] of CASES) {
		const p = await openPage(browser, url);
		await p.evaluate(() => { window.__rescues = []; const s = window.__lean; const o = s.onRestart; s.onRestart = (why) => { window.__rescues.push(why); o(why); }; });
		await setDoc(p, big(n));
		await settled(p);
		const t0 = Date.now();
		await act(p);
		const ok = await settled(p, 120000);
		const rescues = await p.evaluate(() => window.__rescues);
		check(`${name} (${n} declarations)`, ok && !rescues.length, `${ok ? 'settled ' + (Date.now() - t0) + ' ms' : 'never settled'}${rescues.length ? '; restarts: ' + rescues.join(', ') : ''}`);
		await p.close();
	}
	return failures();
}
