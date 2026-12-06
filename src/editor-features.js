// Editor features on top of Lean's language server, after lean.nvim and the VS Code extension:
// indentation that knows Lean's block openers, Lean's brackets, completion, go to definition,
// hover at the cursor, code actions ("Try this:"), the processing bar in the gutter, and diagnostic
// navigation. Everything that asks Lean goes through `getServer()` (a LeanServer, or null while it
// starts) after `sync()`, which hands Lean the editor's latest text.
import { EditorState, StateEffect, StateField, RangeSet } from '@codemirror/state';
import { EditorView, GutterMarker, gutter, keymap, showTooltip, hoverTooltip } from '@codemirror/view';
import { indentService, bracketMatching, getIndentUnit } from '@codemirror/language';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { lintKeymap, nextDiagnostic, previousDiagnostic } from '@codemirror/lint';
import { Vim } from '@replit/codemirror-vim';
import table from './abbreviations.json';

const BRACKETS = '()[]{}⟨⟩⦃⦄«»⟦⟧';

// ---------- positions ----------
export function lspPos(doc, pos) {
	const line = doc.lineAt(pos);
	return { line: line.number - 1, character: pos - line.from };
}
export function cmPos(doc, p) {
	if (!p) return 0;
	const line = doc.line(Math.min(Math.max(p.line + 1, 1), doc.lines));
	return Math.min(line.from + p.character, line.to);
}

// ---------- indentation ----------
// A new line continues the indentation of the last non-blank line above it, one step deeper when
// that line opens a block: it ends with `by`, `:=`, `where`, `do`, `then`, `else`, `from`, `calc`,
// `try`, `=>`/`↦` (cases, match alternatives, `fun`), or leaves a bracket open. A focusing dot
// (`·`) puts the lines after it under the tactic it starts.
const OPENS_BLOCK = /(?:(?:^|[^\w'.])(?:by|where|do|then|else|from|calc|try)|:=|=>|↦|[([{⟨⦃])\s*$/u;
function stripComment(text) {
	// Drop a trailing `-- comment`, ignoring "--" inside strings.
	let inString = false;
	for (let i = 0; i < text.length - 1; i++) {
		const c = text[i];
		if (c === '"' && text[i - 1] !== '\\') inString = !inString;
		else if (!inString && c === '-' && text[i + 1] === '-') return text.slice(0, i);
	}
	return text;
}
// Brackets opened on a line minus those it closes (outside strings; comments already gone).
const OPEN = '([{⟨⦃«⟦';
const CLOSE = ')]}⟩⦄»⟧';
function bracketDepth(code) {
	let depth = 0;
	let inString = false;
	for (let i = 0; i < code.length; i++) {
		const c = code[i];
		if (inString) {
			if (c === '\\') i++;
			else if (c === '"') inString = false;
		} else if (c === '"') inString = true;
		else if (OPEN.includes(c)) depth++;
		else if (CLOSE.includes(c)) depth--;
	}
	return depth;
}
export const leanIndent = indentService.of((cx, pos) => {
	let line = cx.lineAt(pos, -1);
	if (line.from === pos && line.text === cx.state.doc.lineAt(pos).text) {
		// Re-indenting an existing line: look at the one above it.
		if (pos === 0) return 0;
		line = cx.lineAt(pos - 1, -1);
	}
	while (!line.text.trim() && line.from > 0) line = cx.lineAt(line.from - 1, -1);
	if (!line.text.trim()) return 0;
	const unit = getIndentUnit(cx.state);
	const base = /^\s*/.exec(line.text)[0].length;
	const code = stripComment(line.text).trimEnd();
	const bullet = /^(\s*)[·.](?:\s|$)/.exec(code);
	if (OPENS_BLOCK.test(code) || bracketDepth(code) > 0) return (bullet ? bullet[1].length + 2 : base) + unit;
	if (bullet) return bullet[1].length + 2;
	return base;
});

// ---------- Lean's brackets ----------
export const leanBrackets = [
	bracketMatching({ brackets: BRACKETS }),
	closeBrackets(),
	// No auto-closing quote: Lean names end in ' (h', f'').
	EditorState.languageData.of(() => [{ closeBrackets: { brackets: ['(', '[', '{', '"', '⟨', '⦃', '«', '⟦'], before: ')]}"⟩⦄»⟧:;,' } }])
];

// ---------- processing bar ----------
// Lines Lean is still checking get a bar in the gutter, as in lean.nvim and VS Code.
export const setProcessing = StateEffect.define();
const processingField = StateField.define({
	create: () => [],
	update(ranges, tr) {
		for (const e of tr.effects) if (e.is(setProcessing)) return e.value;
		return ranges;
	}
});
class BarMarker extends GutterMarker {
	toDOM() {
		const el = document.createElement('div');
		el.className = 'cm-lean-processing-bar';
		return el;
	}
}
const bar = new BarMarker();
const processingGutter = gutter({
	class: 'cm-lean-processing',
	markers(view) {
		const ranges = view.state.field(processingField);
		if (!ranges.length) return RangeSet.empty;
		const doc = view.state.doc;
		const marks = [];
		for (const r of ranges) {
			const first = Math.min(r.start.line + 1, doc.lines);
			const last = Math.min(r.end.line + 1, doc.lines);
			for (let n = first; n <= last; n++) marks.push(bar.range(doc.line(n).from));
		}
		return RangeSet.of(marks, true);
	},
	lineMarkerChange: (u) => u.transactions.some((t) => t.effects.some((e) => e.is(setProcessing)))
});
export const processingBar = [processingField, processingGutter];

// ---------- a tooltip at the cursor (hover with K, definitions, code actions) ----------
const showCursorTip = StateEffect.define();
const cursorTip = StateField.define({
	create: () => null,
	update(tip, tr) {
		for (const e of tr.effects) if (e.is(showCursorTip)) return e.value;
		if (tip && (tr.docChanged || tr.selection)) return null;
		return tip;
	},
	provide: (f) => showTooltip.from(f)
});
function openTip(view, dom, pos = view.state.selection.main.head) {
	dom.classList.add('hover');
	view.dispatch({ effects: showCursorTip.of({ pos, above: true, create: () => ({ dom }) }) });
}
const closeTip = (view) => {
	if (!view.state.field(cursorTip)) return false;
	view.dispatch({ effects: showCursorTip.of(null) });
	return true;
};

// ---------- how to type a symbol ----------
let reverse;
function waysToType(ch) {
	if (!reverse) {
		reverse = new Map();
		for (const [k, v] of Object.entries(table)) {
			if (v.includes('$CURSOR')) continue;
			const list = reverse.get(v) ?? [];
			list.push(k);
			reverse.set(v, list);
		}
		for (const list of reverse.values()) list.sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
	}
	return reverse.get(ch)?.slice(0, 3);
}
function symbolNote(doc, pos) {
	for (const at of [pos, pos - 1]) {
		if (at < 0 || at >= doc.length) continue;
		const ch = doc.sliceString(at, at + 2).match(/^[\s\S]/u)?.[0];
		if (!ch || ch.charCodeAt(0) < 128) continue;
		const ways = waysToType(ch);
		if (!ways) continue;
		const p = document.createElement('p');
		p.className = 'hover-typing';
		p.append(`Type ${ch} with `);
		ways.forEach((w, i) => {
			if (i) p.append(i === ways.length - 1 ? ' or ' : ', ');
			const code = document.createElement('code');
			code.textContent = `\\${w}`;
			p.append(code);
		});
		return p;
	}
	return null;
}

// ---------- the features, bound to a server ----------
const KIND = { 2: 'method', 3: 'function', 4: 'function', 5: 'property', 6: 'variable', 7: 'class', 9: 'namespace', 10: 'property', 13: 'enum', 14: 'keyword', 20: 'enum', 22: 'class', 23: 'constant' };
const docText = (d) => (typeof d === 'string' ? d : d?.value ?? '');

export function leanFeatures({ getServer, sync, renderMarkdown, getDiagnostics }) {
	const ready = () => {
		const s = getServer();
		if (!s?.worker) return null;
		sync();
		return s;
	};

	async function hoverContent(view, pos) {
		const s = ready();
		const note = symbolNote(view.state.doc, pos);
		let value = null;
		let range = null;
		if (s) {
			try {
				const { line, character } = lspPos(view.state.doc, pos);
				const res = await s.hover(line, character);
				value = docText(res?.contents) || null;
				range = res?.range ?? null;
			} catch {}
		}
		if (!value && !note) return null;
		const dom = document.createElement('div');
		if (value) dom.append(renderMarkdown(value));
		if (note) dom.append(note);
		return { dom, range };
	}

	const hover = hoverTooltip(
		async (view, pos) => {
			const c = await hoverContent(view, pos);
			if (!c) return null;
			const doc = view.state.doc;
			return {
				pos: c.range ? cmPos(doc, c.range.start) : pos,
				end: c.range ? cmPos(doc, c.range.end) : pos,
				above: true,
				create: () => {
					c.dom.className = 'hover';
					return { dom: c.dom };
				}
			};
		},
		{ hoverTime: 250 }
	);

	async function hoverAtCursor(view) {
		const pos = view.state.selection.main.head;
		const c = await hoverContent(view, pos);
		if (c && view.state.selection.main.head === pos) openTip(view, c.dom, pos);
		return true;
	}

	// Completion: Lean's own, filtered here while the word grows; abandoned requests are cancelled.
	async function complete(cx) {
		const word = cx.matchBefore(/[\p{L}\p{N}_'!?.₀-₉ₐ-ₜ]*$/u);
		if (!cx.explicit && (!word || word.to - word.from < 2)) return null;
		const s = ready();
		if (!s) return null;
		const ctrl = new AbortController();
		cx.addEventListener('abort', () => ctrl.abort());
		let res;
		try {
			res = await s.completion(...Object.values(lspPos(cx.state.doc, cx.pos)), ctrl.signal);
		} catch {
			return null;
		}
		const items = Array.isArray(res) ? res : res?.items ?? [];
		if (!items.length || cx.aborted) return null;
		const doc = cx.state.doc;
		const edit = items.find((i) => i.textEdit)?.textEdit;
		const editRange = edit?.insert ?? edit?.replace ?? edit?.range;
		const dot = word ? word.text.lastIndexOf('.') : -1;
		const from = editRange ? cmPos(doc, editRange.start) : word ? word.from + dot + 1 : cx.pos;
		return {
			from,
			validFor: /^[\p{L}\p{N}_'!?₀-₉ₐ-ₜ]*$/u,
			options: items.slice(0, 300).map((item) => ({
				label: item.label,
				detail: item.detail,
				type: KIND[item.kind] ?? 'text',
				apply: item.textEdit?.newText ?? item.insertText ?? item.label,
				boost: item.sortText ? -Number.parseInt(item.sortText, 36) / 1e9 || 0 : 0,
				info: async () => {
					let full = item;
					if (!docText(item.documentation)) {
						try {
							full = (await s.resolveCompletion(item)) ?? item;
						} catch {}
					}
					const text = [full.detail && `\`${full.detail}\``, docText(full.documentation)].filter(Boolean).join('\n\n');
					if (!text) return null;
					const dom = document.createElement('div');
					dom.className = 'hover completion-doc';
					dom.append(renderMarkdown(text));
					return dom;
				}
			}))
		};
	}

	// Go to definition: in this file, jump; elsewhere, say where it lives and link its docs.
	async function definition(view, pos = view.state.selection.main.head) {
		const s = ready();
		if (!s) return true;
		let res;
		try {
			res = await s.definition(...Object.values(lspPos(view.state.doc, pos)));
		} catch {
			return true;
		}
		const loc = Array.isArray(res) ? res[0] : res;
		const uri = loc?.uri ?? loc?.targetUri;
		const range = loc?.targetSelectionRange ?? loc?.range ?? loc?.targetRange;
		if (uri === s.uri) {
			const doc = view.state.doc;
			view.dispatch({ selection: { anchor: cmPos(doc, range.start), head: cmPos(doc, range.end) }, scrollIntoView: true });
			view.focus();
			return true;
		}
		// Elsewhere. The browser has the library's compiled files but not its sources, so Lean
		// usually can't say where; hover still gives the full name, enough to link its docs.
		let name = null;
		try {
			const h = await s.hover(...Object.values(lspPos(view.state.doc, pos)));
			name = /^```lean\n(?:@\[[^\]]*\]\s*)?([^\s(:{[]+)/.exec(docText(h?.contents))?.[1] ?? null;
		} catch {}
		const module = uri
			? decodeURIComponent(uri)
					.replace(/^file:\/\/.*?\/lib\/lean\//, '')
					.replace(/\.(lean|olean)$/, '')
					.replace(/\//g, '.')
			: null;
		const dom = document.createElement('div');
		const p = document.createElement('p');
		const code = (text) => Object.assign(document.createElement('code'), { textContent: text });
		if (module) p.append('Defined in ', code(module));
		else if (name) p.append(code(name), ' is defined in a library, not in this file.');
		else p.append('No definition found here.');
		dom.append(p);
		if (name) {
			const a = document.createElement('a');
			a.href = `https://leanprover-community.github.io/mathlib4_docs/find/?pattern=${encodeURIComponent(name)}#doc`;
			a.target = '_blank';
			a.rel = 'noopener';
			a.textContent = 'Open its documentation';
			dom.append(a);
		}
		openTip(view, dom, pos);
		return true;
	}

	// Code actions at the cursor (Lean's "Try this:" suggestions and the like).
	async function codeActions(view) {
		const s = ready();
		if (!s) return true;
		const doc = view.state.doc;
		const sel = view.state.selection.main;
		const range = { start: lspPos(doc, sel.from), end: lspPos(doc, sel.to) };
		const diagnostics = (getDiagnostics?.() ?? []).filter((d) => d.range.start.line <= range.end.line && d.range.end.line >= range.start.line);
		let actions;
		try {
			actions = (await s.codeActions(range, diagnostics)) ?? [];
		} catch {
			actions = [];
		}
		const dom = document.createElement('div');
		dom.className = 'code-actions';
		if (!actions.length) {
			const p = document.createElement('p');
			p.textContent = 'No code actions here.';
			dom.append(p);
			openTip(view, dom, sel.head);
			return true;
		}
		const buttons = actions.map((a) => {
			const b = document.createElement('button');
			b.type = 'button';
			b.textContent = a.title;
			b.onclick = async () => {
				let full = a;
				if (!a.edit && a.data !== undefined) {
					try {
						full = await s.resolveCodeAction(a);
					} catch {}
				}
				closeTip(view);
				if (full?.edit) applyWorkspaceEdit(view, full.edit, s.uri);
				view.focus();
			};
			b.onkeydown = (e) => {
				const i = buttons.indexOf(b);
				if (e.key === 'ArrowDown') buttons[(i + 1) % buttons.length].focus();
				else if (e.key === 'ArrowUp') buttons[(i - 1 + buttons.length) % buttons.length].focus();
				else if (e.key === 'Escape') {
					closeTip(view);
					view.focus();
				} else return;
				e.preventDefault();
			};
			return b;
		});
		dom.append(...buttons);
		openTip(view, dom, sel.head);
		requestAnimationFrame(() => buttons[0]?.focus());
		return true;
	}

	// Vim: the Neovim LSP mappings lean.nvim users know.
	const cmView = (cm) => cm.cm6;
	Vim.defineAction('leanDefinition', (cm) => definition(cmView(cm)));
	Vim.defineAction('leanHover', (cm) => hoverAtCursor(cmView(cm)));
	Vim.defineAction('leanCodeActions', (cm) => codeActions(cmView(cm)));
	// Like Neovim, ]d and [d move the cursor to the diagnostic without selecting it.
	const toDiagnostic = (move) => (cm) => {
		const view = cmView(cm);
		if (!move(view)) return;
		view.dispatch({ selection: { anchor: view.state.selection.main.from } });
	};
	Vim.defineAction('leanNextDiagnostic', toDiagnostic(nextDiagnostic));
	Vim.defineAction('leanPrevDiagnostic', toDiagnostic(previousDiagnostic));
	Vim.mapCommand('gd', 'action', 'leanDefinition', {}, { context: 'normal' });
	Vim.mapCommand('K', 'action', 'leanHover', {}, { context: 'normal' });
	Vim.mapCommand('gra', 'action', 'leanCodeActions', {}, { context: 'normal' });
	Vim.mapCommand(']d', 'action', 'leanNextDiagnostic', {}, { context: 'normal' });
	Vim.mapCommand('[d', 'action', 'leanPrevDiagnostic', {}, { context: 'normal' });

	return [
		leanIndent,
		leanBrackets,
		processingBar,
		cursorTip,
		hover,
		autocompletion({ override: [complete], activateOnTypingDelay: 120, maxRenderedOptions: 80, icons: true }),
		keymap.of([
			...closeBracketsKeymap,
			...completionKeymap,
			...lintKeymap,
			{ key: 'F12', run: (v) => (definition(v), true) },
			{ key: 'Mod-.', run: (v) => (codeActions(v), true) },
			{ key: 'Mod-k Mod-i', run: (v) => (hoverAtCursor(v), true) },
			{ key: 'Escape', run: closeTip }
		]),
		EditorView.domEventHandlers({
			mousedown(e, view) {
				if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
				const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
				if (pos == null) return false;
				e.preventDefault();
				definition(view, pos);
				return true;
			}
		})
	];
}

// Applies an LSP WorkspaceEdit's changes to this document as one undoable step.
export function applyWorkspaceEdit(view, edit, uri) {
	const edits = [...(edit.changes?.[uri] ?? []), ...(edit.documentChanges ?? []).filter((c) => c.textDocument?.uri === uri).flatMap((c) => c.edits)];
	if (!edits.length) return;
	const doc = view.state.doc;
	const changes = edits.map((e) => ({ from: cmPos(doc, e.range.start), to: cmPos(doc, e.range.end), insert: e.newText }));
	view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.codeaction' });
}
