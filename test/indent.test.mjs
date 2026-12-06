// Indentation of a new line (Enter, Vim's o) after Lean code: a table of the usual cases, and
// random lines checked against the rule itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, rng, SEED } from './helpers.mjs';

const { leanIndent } = await load('editor-features.js');
const { EditorState } = await import('@codemirror/state');
const { getIndentation, indentUnit } = await import('@codemirror/language');

// Indentation CodeMirror gives a new line typed at the end of `text`.
function newLine(text, unit = '  ') {
	const doc = text + '\n';
	const state = EditorState.create({ doc, extensions: [leanIndent, indentUnit.of(unit)] });
	return getIndentation(state, doc.length);
}

const CASES = [
	['theorem t (p : Prop) (hp : p) : p := by', 2],
	['example : True :=', 2],
	['theorem t : p ∧ q := by\n  constructor', 2],
	['  · intro h', 4],
	['  ·', 4],
	['  . exact h', 4],
	['  induction n with', 2],
	['  | succ n ih =>', 4],
	['  | zero => rfl', 2],
	['  have h : p := by', 4],
	['  exact ⟨', 4],
	['  calc a = b := by simp', 2],
	['  calc', 4],
	['def f : Nat → Nat\n  | 0 => 1', 2],
	['  refine fun x => ?_ -- comment by', 2],
	['  simp -- then', 2],
	['  exact h\n\n', 2],
	['  exact h\n\n\n\n', 2],
	['structure P where', 2],
	['  cases h with\n  | inl h => exact h', 2],
	['  match n with', 2],
	['  fun x ↦', 4],
	['  if h : p then', 4],
	['  else', 4],
	['  do', 4],
	['  try', 4],
	['  show p from', 4],
	['  apply foo (', 4],
	['  exact { x := 1,', 4],
	['  exact f [', 4],
	['  ⦃', 4],
	['def s := "a -- b := by"', 0],
	['def s := "-- not a comment" :=', 2],
	['  exact hby', 2], // `hby` is a name, not `by`
	['  exact h.by', 2],
	["  exact h'by", 2],
	['  rw [foo] at h ⊢', 2],
	['    · · exact h', 6],
	['', 0],
	['-- just a comment', 0],
	['  -- comment ending with by', 2],
	['  exact foo (bar', 4],
	['  exact (foo) (bar)', 2],
	['  exact ⟨fun x => (', 4],
	['  simp [a, b] at h', 2],
	['  exact "(" ++ s', 2],
	['  exact "\\"(" ++ s', 2]
];

test('the usual cases', () => {
	const bad = CASES.map(([text, want]) => [text, want, newLine(text)]).filter(([, want, got]) => want !== got);
	assert.deepEqual(bad, []);
});

test('the indent unit is respected', () => {
	assert.equal(newLine('example : True := by', '    '), 4);
	assert.equal(newLine('    · intro h', '    '), 6); // under the bullet's text
	assert.equal(newLine('    · apply foo (', '    '), 10);
});

// The rule: start from the last non-blank line's indentation; deeper by one unit if it ends
// (ignoring a comment) with something that opens a block; under the bullet if it starts with one.
const OPENERS = ['by', ':=', 'where', 'do', 'then', 'else', 'from', 'calc', 'try', '=>', '↦', '(', '[', '{', '⟨', '⦃'];
const PLAIN = ['exact h', 'simp', 'rfl', 'intro x y', 'apply foo', 'rw [h]', 'linarith', 'exact ⟨a, b⟩', 'omega', 'f x'];
test('random lines follow the rule', () => {
	const r = rng();
	for (let i = 0; i < 3000; i++) {
		const indent = r.int(0, 8);
		const bullet = r.chance(0.3) ? r.pick(['· ', '. ']) : '';
		const opens = r.chance(0.5);
		const body = r.pick(PLAIN) + (opens ? ' ' + r.pick(OPENERS) : '');
		const comment = r.chance(0.3) ? ' -- ' + r.pick(['note', 'by', ':=', '(']) : '';
		const blanks = '\n'.repeat(r.int(0, 3));
		const line = ' '.repeat(indent) + bullet + body + comment;
		const prefix = r.chance(0.5) ? 'theorem t : p := by\n' : '';
		const want = (bullet ? indent + 2 : indent) + (opens ? 2 : 0);
		const got = newLine(prefix + line + blanks);
		if (got !== want) assert.fail(`seed ${SEED}: ${JSON.stringify(line + blanks)}: got ${got}, want ${want}`);
	}
});
