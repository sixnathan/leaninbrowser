// Random editing, as a person might do it (typing at any speed, deleting, undo, pasting, Enter,
// completion, the odd import line), then: Lean must settle, must not have needed a rescue
// restart, and what it shows must match a fresh page given the same text. That last check catches
// stale or mixed-up results from incremental checking and from the edit protocol.
import { MOD, diagnostics, doc, openPage, reporter, setDoc, settled } from './lib.mjs';

const START = `theorem add_zero' (n : Nat) : n + 0 = n := by
  simp

theorem and_swap (p q : Prop) (h : p ∧ q) : q ∧ p := by
  constructor
  · exact h.2
  · exact h.1

def double (n : Nat) : Nat := 2 * n

example : double 3 = 6 := rfl

theorem le_ex (a b : Nat) (h : a < b) : a + 1 ≤ b := by
  omega
`;
const SNIPPETS = ['exact h', 'simp', 'rfl', 'omega', 'intro x', 'constructor', '· exact h.1', 'apply Nat.succ_le_of_lt', ' + 1', '(', ')', '⟨', 'example : 1 = 1 := rfl', 'theorem z : True := by\n  trivial', 'sorry', '#eval double 4', 'have h2 : 1 = 1 := rfl', 'cases h with\n  | intro a b => exact ⟨b, a⟩'];
const normalize = (ds) => ds.map((d) => d.replace(/\?m\.\d+/g, '?m').replace(/_uniq\.\d+/g, '_uniq').replace(/✝\d*/g, '✝'));

function rng(seed) {
	let a = seed >>> 0;
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), a | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return { next, int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), pick: (xs) => xs[Math.floor(next() * xs.length)], chance: (q) => next() < q };
}

export default async function fuzz(browser, url, { rounds = 4, ops = 60, seed = Date.now() % 1e9 } = {}) {
	const { check, failures } = reporter('fuzz');
	for (let round = 0; round < rounds; round++) {
		const r = rng(seed + round);
		const p = await openPage(browser, url);
		await p.evaluate(() => {
			window.__rescues = [];
			const s = window.__lean;
			const o = s.onRestart;
			s.onRestart = (why) => {
				if (!/imports changed|header/i.test(why)) window.__rescues.push(why);
				o(why);
			};
		});
		await setDoc(p, START, 0);
		await settled(p);
		for (let i = 0; i < ops; i++) {
			const len = (await doc(p)).length;
			const roll = r.next();
			if (roll < 0.4) {
				await p.evaluate((pos) => window.__leanView.dispatch({ selection: { anchor: pos } }), r.int(0, len));
				await p.keyboard.type(r.pick(SNIPPETS), { delay: r.pick([0, 5, 20, 60]) });
			} else if (roll < 0.55) {
				const from = r.int(0, len);
				await p.evaluate(([a, b]) => window.__leanView.dispatch({ changes: { from: a, to: b, insert: '' } }), [from, Math.min(len, from + r.int(1, 30))]);
			} else if (roll < 0.65) {
				for (let k = r.int(1, 4); k > 0; k--) await p.keyboard.press(`${MOD}+z`);
			} else if (roll < 0.75) {
				await p.keyboard.press('Enter');
				await p.keyboard.type(r.pick(SNIPPETS), { delay: 10 });
			} else if (roll < 0.82) {
				await p.keyboard.press('Control+Space');
				await p.waitForTimeout(r.int(50, 600));
				await p.keyboard.press(r.chance(0.5) ? 'Escape' : 'Enter');
			} else if (roll < 0.86) {
				const text = await doc(p);
				if (text.startsWith('import')) await p.evaluate(() => { const v = window.__leanView; v.dispatch({ changes: { from: 0, to: v.state.doc.line(1).to + 1, insert: '' } }); });
				else {
					await p.evaluate(() => window.__leanView.dispatch({ selection: { anchor: 0 } }));
					await p.keyboard.type('import Std.Data.HashMap\n', { delay: r.pick([0, 30]) });
				}
			} else {
				await p.keyboard.press(r.pick(['Backspace', 'Delete', 'ArrowDown', 'ArrowUp', 'Tab']));
			}
			if (r.chance(0.15)) await p.waitForTimeout(r.int(100, 2500));
		}
		const done = await settled(p, 240000);
		const text = await doc(p);
		const shown = normalize(await diagnostics(p));
		const rescues = await p.evaluate(() => window.__rescues);
		await p.close();
		const fresh = await openPage(browser, url);
		await setDoc(fresh, text, 0);
		await settled(fresh, 240000);
		const want = normalize(await diagnostics(fresh));
		await fresh.close();
		const same = JSON.stringify(shown) === JSON.stringify(want);
		check(`round ${round + 1} (seed ${seed + round}): settled`, done);
		check(`round ${round + 1}: no rescue restarts`, !rescues.length, rescues.join('; '));
		check(`round ${round + 1}: results match a fresh check of the same text`, same, same ? `${shown.length} messages` : `edited: ${JSON.stringify(shown.slice(0, 3))}\n     fresh: ${JSON.stringify(want.slice(0, 3))}\n     text: ${JSON.stringify(text.slice(0, 300))}`);
		check(`round ${round + 1}: no page errors`, !p.errors.length, p.errors[0]);
	}
	return failures();
}
