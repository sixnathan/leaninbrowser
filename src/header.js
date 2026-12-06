// The modules a Lean file imports, read from its header the way Lean's parser reads it:
// optional `module`, optional `prelude`, then `[public] [meta] import [all] A.B` lines, with
// comments and whitespace anywhere between tokens. Names come back unescaped (`«a b».C` is
// "a b.C"), as Lean prints them; the result also says whether the file is a `prelude`.
// test/header.test.mjs checks this against Lean's own parser on random headers.

// Lean's identifier characters (Lean.isIdFirst / isIdRest): letters, `_`, letter-like symbols
// (Greek, Coptic, ℕ and friends), and in the rest also digits, `'`, `!`, `?` and subscripts.
const LETTER_LIKE = '\\u03b1-\\u03c9\\u0391-\\u03a9\\u03ca-\\u03fb\\u1f00-\\u1ffe\\u2100-\\u214f\\u{1d49c}-\\u{1d59f}';
const ID_FIRST = new RegExp(`[A-Za-z_${LETTER_LIKE}]`, 'u');
const ID_REST = new RegExp(`[A-Za-z0-9_'!?${LETTER_LIKE}\\u2080-\\u2089\\u2090-\\u209c\\u1d62-\\u1d6a\\u2c7c]`, 'u');
const KEYWORDS = new Set(['module', 'prelude', 'public', 'meta', 'import', 'all']);

export function importsOf(text) {
	const out = [];
	let i = 0;
	const n = text.length;
	const ch = () => String.fromCodePoint(text.codePointAt(i));
	// Whitespace (space and newlines: Lean rejects tabs) and comments; doc comments (`/--`, `/-!`)
	// are not whitespace to Lean.
	const skip = () => {
		for (;;) {
			while (i < n && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r')) i++;
			if (text.startsWith('--', i)) {
				while (i < n && text[i] !== '\n') i++;
			} else if (text.startsWith('/-', i) && text[i + 2] !== '-' && text[i + 2] !== '!') {
				let depth = 0;
				do {
					if (text.startsWith('/-', i)) (depth++, (i += 2));
					else if (text.startsWith('-/', i)) (depth--, (i += 2));
					else i++;
				} while (depth > 0 && i < n);
			} else return;
		}
	};
	// One identifier at i (dotted, segments plain or «quoted»), or null; i is left after it.
	const ident = () => {
		const start = i;
		const parts = [];
		for (;;) {
			if (text[i] === '«') {
				const end = text.indexOf('»', i + 1);
				if (end < 0) break;
				parts.push(text.slice(i + 1, end));
				i = end + 1;
			} else if (i < n && ID_FIRST.test(ch())) {
				const s = i;
				i += ch().length;
				while (i < n && ID_REST.test(ch())) i += ch().length;
				parts.push(text.slice(s, i));
			} else break;
			// Another segment only if a dot is followed by the start of one.
			if (text[i] === '.' && (text[i + 1] === '«' || (i + 1 < n && ID_FIRST.test(String.fromCodePoint(text.codePointAt(i + 1)))))) i++;
			else return parts.join('.');
		}
		i = start;
		return parts.length ? parts.join('.') : null;
	};
	// The next token if it is the given keyword (a whole identifier, not a prefix): consumed.
	const keyword = (word) => {
		const save = i;
		const got = ident();
		if (got === word && !text.slice(save, i).includes('«')) {
			skip();
			return true;
		}
		i = save;
		return false;
	};
	skip();
	keyword('module');
	if (keyword('prelude')) out.prelude = true;
	for (;;) {
		const save = i;
		keyword('public');
		keyword('meta');
		if (!keyword('import')) {
			i = save;
			break;
		}
		keyword('all');
		const name = ident();
		if (!name || KEYWORDS.has(name)) break;
		out.push(name);
		skip();
	}
	return out;
}

export const isCore = (mod) => mod === 'Init' || mod.startsWith('Init.');

// What Lean's header amounts to: a change here means Lean has to import afresh.
export const headerKey = (text) => {
	const imports = importsOf(text);
	return (imports.prelude ? 'prelude;' : '') + imports.join(',');
};
