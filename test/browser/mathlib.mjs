// Real Mathlib imports (needs the Mathlib packs in the build): each file checks with the
// expected messages, and an edit afterwards rechecks quickly.
import { diagnostics, openPage, reporter, setDoc, settled } from './lib.mjs';

const FILES = [
	['tactics', `import Mathlib.Tactic

example (a b : ℤ) : (a + b)^2 = a^2 + 2*a*b + b^2 := by ring
example (x y : ℝ) (h : x < y) (h' : 0 < x) : x / 2 < y := by linarith
example (a b : ℕ) (h : a < b) : a + 1 ≤ b := by omega
example (x : ℝ) : 0 ≤ x ^ 2 + 1 := by positivity
example : Nat.Prime 97 := by norm_num
example (s : Finset ℕ) : s ⊆ s := by simp
theorem foo (n : ℕ) : n + 0 = n := by exact?
`, (ds) => ds.length === 1 && /Try this/.test(ds[0])],
	['real numbers', `import Mathlib.Basic.Real.Basic
import Mathlib.Tactic.Linarith

example (x : ℝ) (h : 2 * x + 1 = 5) : x = 2 := by linarith
`, (ds) => ds.length === 0],
	['analysis', `import Mathlib.Analysis.SpecialFunctions.Pow.Real

example (x : ℝ) : Real.log (Real.exp x) = x := Real.log_exp x
`, (ds) => ds.length === 0],
	['number theory', `import Mathlib.NumberTheory.Divisors
import Mathlib.Tactic

example : Nat.divisors 12 = {1, 2, 3, 4, 6, 12} := by decide
`, (ds) => ds.length === 0],
	['import Mathlib explains itself', 'import Mathlib\n\nexample : 1 = 1 := rfl\n', (ds, shown) => /too big for Lean in a browser tab/.test(shown)]
];

export default async function mathlib(browser, url) {
	const { check, failures } = reporter('mathlib');
	for (const [name, text, ok] of FILES) {
		const p = await openPage(browser, url);
		const t0 = Date.now();
		await setDoc(p, text, 0);
		await p.waitForTimeout(1500);
		const done = await settled(p, 400000);
		const ds = await diagnostics(p);
		const shown = await p.$eval('#diagnostics', (e) => e.innerText);
		check(`${name}`, done && ok(ds, shown), `${done ? Math.round((Date.now() - t0) / 1000) + ' s' : 'never settled'}; ${ds.map((d) => d.slice(0, 80)).join(' | ') || 'no messages'}`);
		if (done && name === 'tactics') {
			const t1 = Date.now();
			await p.evaluate(() => { const v = window.__leanView; v.dispatch({ changes: { from: v.state.doc.length, insert: 'example (a b : ℕ) : a + b = b + a := by ring\n' } }); });
			const again = await settled(p, 60000);
			check('an edit after Mathlib loaded rechecks quickly', again && Date.now() - t1 < 5000, `${Date.now() - t1} ms`);
		}
		await p.close();
	}
	return failures();
}
