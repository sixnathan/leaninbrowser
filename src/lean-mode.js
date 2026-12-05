import { StreamLanguage } from '@codemirror/language';

const keywords = new Set(
	('theorem lemma def example abbrev instance structure class inductive where with match fun let have show ' +
		'from by at in if then else do return for mut namespace section end open variable universe import ' +
		'deriving extends calc termination_by decreasing_by noncomputable partial private protected unsafe ' +
		'macro syntax macro_rules notation infix infixl infixr prefix postfix set_option attribute local ' +
		'mutual axiom opaque Type Prop Sort sorry').split(' ')
);
const tactics = new Set(
	('rfl simp intro intros apply exact refine constructor cases induction rw rewrite omega decide trivial ' +
		'assumption contradiction exfalso use exists left right unfold specialize obtain rcases rintro ' +
		'repeat first try all_goals any_goals case next funext ext congr calc subst injection norm_num ' +
		'simp_all simpa linarith nlinarith positivity aesop').split(' ')
);

export const lean = StreamLanguage.define({
	name: 'lean4',
	startState: () => ({ commentDepth: 0 }),
	token(stream, state) {
		if (state.commentDepth > 0) {
			while (!stream.eol()) {
				if (stream.match('/-')) state.commentDepth++;
				else if (stream.match('-/')) {
					if (--state.commentDepth === 0) break;
				} else stream.next();
			}
			return 'comment';
		}
		if (stream.eatSpace()) return null;
		if (stream.match('--')) {
			stream.skipToEnd();
			return 'comment';
		}
		if (stream.match('/-')) {
			state.commentDepth = 1;
			return 'comment';
		}
		if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return 'string';
		if (stream.match(/^'(?:[^'\\]|\\.)'/)) return 'string';
		if (stream.match(/^#[a-zA-Z_]+/)) return 'meta';
		if (stream.match(/^@\[[^\]]*\]/)) return 'meta';
		if (stream.match(/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/)) return 'number';
		if (stream.match(/^[A-Za-z_À-ɏͰ-Ͽἀ-῿][\w'!?À-ɏͰ-Ͽ₀-ₜ.]*/)) {
			const w = stream.current();
			if (keywords.has(w)) return 'keyword';
			if (tactics.has(w)) return 'atom';
			if (/^[A-Z]/.test(w)) return 'typeName';
			return 'variableName';
		}
		if (stream.match(/^(?:[:=]=|=>|->|<-|←|→|↔|∀|∃|λ|×|∧|∨|¬|≠|≤|≥|⟨|⟩|⊢|∘|·|:=|\|)/)) return 'operator';
		stream.next();
		return null;
	},
	languageData: { commentTokens: { line: '--', block: { open: '/-', close: '-/' } } }
});

// Lean-style input: typing \to then a space or punctuation turns it into →.
export const abbreviations = {
	to: '→', r: '→', rightarrow: '→', l: '←', leftarrow: '←', gets: '←', iff: '↔', lr: '↔',
	and: '∧', or: '∨', not: '¬', neg: '¬', forall: '∀', all: '∀', exists: '∃', ex: '∃',
	fun: 'λ', lam: 'λ', lambda: 'λ', ne: '≠', neq: '≠', le: '≤', ge: '≥', times: '×', x: '×',
	circ: '∘', comp: '∘', cdot: '·', '.': '·', langle: '⟨', rangle: '⟩', '<': '⟨', '>': '⟩',
	N: 'ℕ', Nat: 'ℕ', Z: 'ℤ', Q: 'ℚ', R: 'ℝ', C: 'ℂ', in: '∈', notin: '∉', sub: '⊆', subset: '⊆',
	ssub: '⊂', cup: '∪', cap: '∩', empty: '∅', vdash: '⊢', '|-': '⊢', top: '⊤', bot: '⊥',
	equiv: '≃', iso: '≅', sum: '∑', prod: '∏', inf: '⊓', sup: '⊔', '0': '₀', '1': '₁', '2': '₂',
	alpha: 'α', a: 'α', beta: 'β', b: 'β', gamma: 'γ', g: 'γ', delta: 'δ', epsilon: 'ε', e: 'ε',
	lambda_: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', tau: 'τ', phi: 'φ', psi: 'ψ', omega: 'ω',
	Gamma: 'Γ', Delta: 'Δ', Sigma: 'Σ', Pi: 'Π', Omega: 'Ω', inv: '⁻¹', '-1': '⁻¹', mapsto: '↦'
};
