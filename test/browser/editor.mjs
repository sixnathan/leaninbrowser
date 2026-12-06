// Editor features against the real wasm Lean: indentation, brackets, completion, hover,
// definitions, code actions, the processing bar, diagnostic navigation, Vim, typing latency.
import { MOD, cursor, doc, moveTo, openPage, reporter, setDoc, settled } from './lib.mjs';

export default async function editor(browser, url) {
	const { check, failures } = reporter('editor');
	let p = await openPage(browser, url);

	// indentation (the full rule is covered by test/indent.test.mjs; this is the real keypress)
	for (const [text, want] of [
		['theorem t (p : Prop) (hp : p) : p := by', 2],
		['  · intro h', 4],
		['  exact foo (bar', 4],
		['  exact h\n\n', 2]
	]) {
		await setDoc(p, text);
		await p.keyboard.press('Enter');
		const d = await doc(p);
		check(`Enter after ${JSON.stringify(text.trim())}`, d.length - d.lastIndexOf('\n') - 1 === want, `got ${d.length - d.lastIndexOf('\n') - 1}`);
	}

	// brackets
	await setDoc(p, 'example : ');
	await p.keyboard.type('(');
	check('( closes itself', (await doc(p)) === 'example : ()');
	await setDoc(p, 'have h');
	await p.keyboard.type("'");
	check("' after a name is left alone", (await doc(p)) === "have h'", JSON.stringify(await doc(p)));
	await setDoc(p, 'exact ');
	await p.keyboard.type('\\<>');
	check('\\<> gives ⟨⟩ with the cursor inside', (await doc(p)).startsWith('exact ⟨⟩') && (await cursor(p)) === 'exact ⟨'.length, JSON.stringify(await doc(p)));

	// completion
	await setDoc(p, 'example : Nat := Nat.suc');
	await settled(p);
	await p.keyboard.press('Control+Space');
	const got = await p.waitForSelector('.cm-tooltip-autocomplete li', { timeout: 60000 }).then(() => true, () => false);
	const labels = got ? await p.$$eval('.cm-tooltip-autocomplete li', (ls) => ls.map((l) => l.innerText.replace(/\s+/g, ' ')).slice(0, 5)) : [];
	check('completion offers succ for Nat.suc', got && labels.some((l) => l.startsWith('succ')), labels.join(' | '));
	if (got) {
		await p.waitForTimeout(150);
		await p.keyboard.press('Enter');
		check('accepting a completion inserts it', /Nat\.succ/.test(await doc(p)), JSON.stringify(await doc(p)));
	}
	await p.keyboard.press('Escape');
	await setDoc(p, 'example : Nat := Nat.');
	await settled(p);
	await p.keyboard.type('ad', { delay: 60 });
	check('completion opens while typing', await p.waitForSelector('.cm-tooltip-autocomplete li', { timeout: 60000 }).then(() => true, () => false));
	await p.keyboard.press('Escape');

	// hover
	await setDoc(p, 'example (p q : Prop) (h : p → q) (hp : p) : q := h hp');
	await settled(p);
	const arrow = await p.evaluate(() => {
		const v = window.__leanView;
		const r = v.coordsAtPos(v.state.doc.toString().indexOf('→'));
		return { x: r.left + 3, y: (r.top + r.bottom) / 2 };
	});
	await p.mouse.move(arrow.x, arrow.y);
	const hov = await p.waitForSelector('.cm-tooltip-hover .hover-typing', { timeout: 15000 }).then((e) => e.innerText(), () => null);
	check('hover on → says how to type it', !!hov && /Type → with \\/.test(hov), hov ?? 'no tooltip');
	await p.mouse.move(5, 5);

	// definitions
	await setDoc(p, 'def myConst : Nat := 3\n\nexample : myConst = 3 := rfl\n');
	await settled(p);
	await moveTo(p, (await doc(p)).lastIndexOf('myConst') + 2);
	await p.keyboard.press('F12');
	await p.waitForTimeout(1500);
	check('F12 jumps to a definition in the file', (await cursor(p)) <= 12, `cursor ${await cursor(p)}`);
	await setDoc(p, 'example : Nat := Nat.succ 1\n');
	await settled(p);
	await moveTo(p, 'example : Nat := Nat.su'.length);
	await p.keyboard.press('F12');
	const defTip = await p.waitForSelector('.cm-tooltip.hover, .cm-tooltip .hover', { timeout: 15000 }).then((e) => e.innerText(), () => null);
	check('F12 on a library name points to its docs', !!defTip && /defined in a library/.test(defTip), defTip ?? 'no tooltip');

	// code actions
	await setDoc(p, 'example : 2 + 2 = 4 := by\n  exact?\n');
	await settled(p);
	await moveTo(p, 'example : 2 + 2 = 4 := by\n  exa'.length);
	await p.keyboard.press(`${MOD}+.`);
	const btn = await p.waitForSelector('.code-actions button', { timeout: 30000 }).then((e) => e, () => null);
	check('Mod-. lists code actions for exact?', !!btn, btn ? await btn.innerText() : 'none');
	if (btn) {
		await p.keyboard.press('Enter');
		await p.waitForTimeout(500);
		check('applying the code action replaces exact?', !(await doc(p)).includes('exact?'), JSON.stringify(await doc(p)));
	}

	// processing bar
	await setDoc(p, Array.from({ length: 80 }, (_, i) => `theorem p${i} (a b c : Nat) (h : a < b) (h' : b < c) : a + 1 < c + ${i} := by\n  omega\n`).join('\n'));
	check('the processing bar shows while checking', await p.waitForSelector('.cm-lean-processing-bar', { timeout: 20000 }).then(() => true, () => false));
	await settled(p);
	await p.waitForTimeout(300);
	check('the processing bar clears when done', (await p.$$('.cm-lean-processing-bar')).length === 0);

	// diagnostics navigation
	await setDoc(p, 'example : True := trivial\n\nexample : False := trivial\n');
	await settled(p);
	await moveTo(p, 0);
	await p.keyboard.press('F8');
	await p.waitForTimeout(300);
	check('F8 moves to the next diagnostic', (await cursor(p)) > 20, `cursor ${await cursor(p)}`);

	// typing latency in a big file
	const big = Array.from({ length: 300 }, (_, i) => `theorem t${i} (a b : Nat) : a + b = b + a := by\n  omega\n`).join('\n');
	await setDoc(p, big);
	await settled(p);
	await p.evaluate(() => {
		window.__long = [];
		try {
			new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__long.push(e.duration))).observe({ type: 'longtask', buffered: false });
		} catch {}
	});
	const t0 = Date.now();
	await p.keyboard.type('\ntheorem extra (n : Nat) : n + 0 = n := by\nsimp\n', { delay: 15 });
	const long = await p.evaluate(() => window.__long);
	check('typing in a 900-line file has no long pauses', long.filter((d) => d > 100).length === 0, `${Date.now() - t0} ms for 48 keys; long tasks: ${long.map(Math.round).join(',') || 'none'}`);
	await p.close();

	// vim
	p = await openPage(browser, url, { keymap: 'vim' });
	await setDoc(p, 'theorem t (p : Prop) (hp : p) : p := by', 0);
	await p.keyboard.press('Escape');
	await p.keyboard.type('o');
	await p.keyboard.type('exact hp');
	await p.keyboard.press('Escape');
	check('vim o after `by` indents', (await doc(p)).endsWith('\n  exact hp'), JSON.stringify(await doc(p)));
	await setDoc(p, 'def myConst : Nat := 3\n\nexample : myConst = 3 := rfl\n', 0);
	await settled(p);
	await p.keyboard.press('Escape');
	await moveTo(p, (await doc(p)).lastIndexOf('myConst') + 1);
	await p.keyboard.type('gd');
	await p.waitForTimeout(1500);
	check('vim gd jumps to the definition', (await cursor(p)) < 15, `cursor ${await cursor(p)}`);
	await moveTo(p, 6);
	await p.keyboard.type('K');
	check('vim K shows the hover', await p.waitForSelector('.cm-tooltip.hover, .cm-tooltip .hover', { timeout: 15000 }).then(() => true, () => false));
	await setDoc(p, 'example : True := trivial\n\nexample : False := trivial\n', 0);
	await settled(p);
	await p.keyboard.press('Escape');
	await p.keyboard.type(']d');
	await p.waitForTimeout(300);
	check('vim ]d moves to the next diagnostic', (await cursor(p)) > 20, `cursor ${await cursor(p)}`);
	await p.keyboard.type('gcc');
	check('vim gcc comments the line', (await doc(p)).includes('-- example : False := trivial'), JSON.stringify(await doc(p)));
	await p.close();
	return failures();
}
