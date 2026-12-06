// The page's reading of a file's header (which imports to load, when to restart Lean) against
// Lean's own: random headers are parsed by both and must agree. Needs native Lean 4.34.1 via elan
// for the comparison; the fixed cases run regardless.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { headerKey, importsOf } from '../src/header.js';
import { SEED, rng, writeTemp } from './helpers.mjs';

const FIXED = [
	['', []],
	['def x := 1', []],
	['import Std', ['Std']],
	['import Std.Data.HashMap\nimport Mathlib.Tactic\n\ndef x := 1', ['Std.Data.HashMap', 'Mathlib.Tactic']],
	['-- a comment\nimport A\n/- block /- nested -/ -/ import B\n', ['A', 'B']],
	['module\n\npublic import A\npublic meta import B\nimport all C\n', ['A', 'B', 'C']],
	['prelude\nimport Init.Core', ['Init.Core']],
	['import A def', ['A']],
	['theorem t : True := trivial\nimport A', []]
];

test('fixed headers', () => {
	for (const [text, want] of FIXED) assert.deepEqual([...importsOf(text)], want, JSON.stringify(text));
	assert.equal(headerKey('prelude\nimport A'), 'prelude;A');
	assert.notEqual(headerKey('import A'), headerKey('prelude\nimport A'));
	assert.equal(headerKey('import A\n\ndef x := 1'), headerKey('import A\n-- edit\ndef y := 2'));
});

function lean(args) {
	return execFileSync('lean', ['+leanprover/lean4:v4.34.1', ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}
let haveLean = true;
try {
	lean(['--version']);
} catch {
	haveLean = false;
}

const NAMES = ['Std', 'Std.Data.HashMap', 'Init.Data.List', 'Lean.Elab', 'A', 'A.B.C', "Foo'.bar", 'x₁.y', '«weird name».B', 'Mathlib.Tactic', 'a_b.c9', 'αβ.γ', 'ℕat.x', 'A.«b.c»', 'x!.y?', '_x', 'A.B.'];
const TRIVIA = [' ', '\n', '\t', '  \n\n', '-- comment\n', '--no space\n', '/- block -/', '/- a /- nested -/ b -/', '/-\nmulti\nline\n-/', '\r\n', '/-- doc -/\n', '/-! module doc -/\n', '/- unterminated', '--\n', '/--/ -/'];
const BODIES = ['', 'def x := 1\n', '#eval 1\n', 'theorem t : True := trivial\n', 'imports\n', 'importx\n', 'open Nat\n', '-- trailing\n', 'section\nend\n', 'example : 1 = 1 := rfl\n', 'set_option pp.all true\n'];

function randomHeader(r) {
	const t = () => (r.chance(0.7) ? r.pick(TRIVIA) : r.pick(TRIVIA) + r.pick(TRIVIA));
	let s = r.chance(0.3) ? t() : '';
	const isModule = r.chance(0.3);
	if (isModule) s += 'module' + t();
	if (r.chance(0.15)) s += 'prelude' + t();
	for (let i = r.int(0, 4); i > 0; i--) {
		if (isModule && r.chance(0.4)) s += 'public ';
		if (isModule && r.chance(0.2)) s += 'meta ';
		s += 'import' + (r.chance(0.1) ? t() : ' ');
		if (r.chance(0.15)) s += 'all ';
		s += r.pick(NAMES) + t();
	}
	return s + r.pick(BODIES);
}

const ORACLE = new URL('./header-oracle.lean', import.meta.url).pathname;

test('random headers: the page reads the same header as Lean', { skip: !haveLean && 'native Lean 4.34.1 not available' }, () => {
	const r = rng();
	const texts = Array.from({ length: Number(process.env.HEADERS ?? 1500) }, () => randomHeader(r));
	const files = texts.map((t, i) => writeTemp(`h${i}.lean`, t));
	const res = lean(['--run', ORACLE, ...files]).trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(res.length, texts.length);
	let compared = 0;
	const mismatches = [];
	for (const [i, text] of texts.entries()) {
		const { errors, prelude, imports } = res[i];
		if (errors) continue; // Lean rejects the header (and reports it); nothing to load
		compared++;
		const got = importsOf(text);
		const ours = { prelude: got.prelude === true, imports: [...got] };
		const theirs = { prelude, imports };
		if (JSON.stringify(ours) !== JSON.stringify(theirs)) mismatches.push({ text, ours, theirs });
	}
	assert.ok(compared > texts.length / 3, `only ${compared} headers were valid Lean`);
	assert.deepEqual(mismatches.slice(0, 4), [], `seed ${SEED}: ${mismatches.length} of ${compared} differ`);
});
