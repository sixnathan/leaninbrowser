// The modules a Lean file imports, read from its header the way Lean does:
// optional `module` / `prelude`, then `[public] [meta] import [all] A.B` lines, with comments.
export function importsOf(text) {
	const out = [];
	let i = 0;
	const n = text.length;
	const skip = () => {
		for (;;) {
			while (i < n && /\s/.test(text[i])) i++;
			if (text.startsWith('--', i)) {
				while (i < n && text[i] !== '\n') i++;
			} else if (text.startsWith('/-', i)) {
				let depth = 0;
				do {
					if (text.startsWith('/-', i)) (depth++, (i += 2));
					else if (text.startsWith('-/', i)) (depth--, (i += 2));
					else i++;
				} while (depth > 0 && i < n);
			} else return;
		}
	};
	const word = () => /^[^\s()[\]{},]*/.exec(text.slice(i, i + 300))[0];
	for (;;) {
		skip();
		let w = word();
		if (w === 'module' || w === 'prelude') {
			if (w === 'prelude') out.prelude = true;
			i += w.length;
			continue;
		}
		const save = i;
		const take = () => {
			i += w.length;
			skip();
			w = word();
		};
		if (w === 'public') take();
		if (w === 'meta') take();
		if (w !== 'import') {
			i = save;
			break;
		}
		take();
		if (w === 'all') take();
		if (!w) break;
		out.push(w);
		i += w.length;
	}
	return out;
}

export const isCore = (mod) => mod === 'Init' || mod.startsWith('Init.');

// What Lean's header amounts to: a change here means Lean has to import afresh.
export const headerKey = (text) => {
	const imports = importsOf(text);
	return (imports.prelude ? 'prelude;' : '') + imports.join(',');
};
