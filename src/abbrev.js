// Lean-style Unicode input, following the rules of the Lean VS Code extension:
// typing "\" starts an abbreviation, which stays underlined while it is typed. It is replaced
// as soon as it is complete and nothing longer starts with it, or when the next character can no
// longer continue it, or on Space / Tab / Enter, or when the cursor leaves it.
// The table is the extension's abbreviations.json (Apache-2.0, leanprover/vscode-lean4).
import { StateEffect, StateField, Prec } from '@codemirror/state';
import { Decoration, EditorView, keymap } from '@codemirror/view';
import table from './abbreviations.json';

const LEADER = '\\';
const keys = Object.keys(table).sort((a, b) => a.length - b.length || (a < b ? -1 : 1));

const prefixCache = new Map();
function withPrefix(prefix) {
	let hit = prefixCache.get(prefix);
	if (!hit) {
		hit = keys.filter((k) => k.startsWith(prefix));
		if (prefixCache.size > 5000) prefixCache.clear();
		prefixCache.set(prefix, hit);
	}
	return hit;
}

// Longest-prefix conversion, as in the extension: "alp" -> "α", "alp7" -> "α7".
export function replacementFor(abbrev) {
	if (!abbrev) return undefined;
	const match = withPrefix(abbrev)[0];
	if (match) return table[match];
	const head = replacementFor(abbrev.slice(0, -1));
	return head === undefined ? undefined : head + abbrev.slice(-1);
}

function uniqueAndComplete(abbrev) {
	return abbrev in table && withPrefix(abbrev).length === 1;
}

const track = StateEffect.define();
const untrack = StateEffect.define();

const tracked = StateField.define({
	create: () => null,
	update(value, tr) {
		for (const e of tr.effects) {
			if (e.is(track)) return e.value;
			if (e.is(untrack)) return null;
		}
		if (!value || !tr.docChanged) return value;
		const from = tr.changes.mapPos(value.from, 1, 1);
		const to = tr.changes.mapPos(value.to, 1);
		if (from === null || to <= from || tr.newDoc.sliceString(from, from + 1) !== LEADER) return null;
		return { from, to };
	},
	provide: (f) =>
		EditorView.decorations.from(f, (v) =>
			v && v.to > v.from ? Decoration.set([Decoration.mark({ class: 'cm-abbrev' }).range(v.from, v.to)]) : Decoration.none
		)
});

function replace(view, extraText = '', extraCaret = true) {
	const t = view.state.field(tracked);
	if (!t) return false;
	const abbrev = view.state.sliceDoc(t.from + 1, t.to);
	const symbol = replacementFor(abbrev);
	if (symbol === undefined) {
		view.dispatch({ effects: untrack.of(null) });
		return false;
	}
	const cursorAt = symbol.indexOf('$CURSOR');
	const text = symbol.replace('$CURSOR', '');
	const insert = text + extraText;
	const caret = cursorAt >= 0 ? t.from + cursorAt : t.from + text.length + (extraCaret ? extraText.length : 0);
	view.dispatch({
		changes: { from: t.from, to: t.to, insert },
		selection: { anchor: caret },
		effects: untrack.of(null),
		userEvent: 'input.complete'
	});
	return true;
}

const input = EditorView.inputHandler.of((view, from, to, text) => {
	const t = view.state.field(tracked);
	if (!t) {
		if (text === LEADER && from === to) {
			view.dispatch({
				changes: { from, insert: LEADER },
				selection: { anchor: from + 1 },
				effects: track.of({ from, to: from + 1 }),
				userEvent: 'input.type'
			});
			return true;
		}
		return false;
	}
	if (from !== to || from !== t.to || text.length !== 1) return false;
	const abbrev = view.state.sliceDoc(t.from + 1, t.to);
	const next = abbrev + text;
	if (withPrefix(next).length > 0) {
		view.dispatch({
			changes: { from, insert: text },
			selection: { anchor: from + 1 },
			effects: track.of({ from: t.from, to: t.to + 1 }),
			userEvent: 'input.type'
		});
		if (uniqueAndComplete(next)) replace(view);
		return true;
	}
	// The character cannot continue the abbreviation: convert it, then type the character.
	if (text === LEADER) {
		if (!replace(view)) return false;
		const at = view.state.selection.main.head;
		view.dispatch({
			changes: { from: at, insert: LEADER },
			selection: { anchor: at + 1 },
			effects: track.of({ from: at, to: at + 1 }),
			userEvent: 'input.type'
		});
		return true;
	}
	return replace(view, text);
});

// Leaving the abbreviation with the cursor converts it.
const leave = EditorView.updateListener.of((u) => {
	const t = u.state.field(tracked);
	if (!t || !u.selectionSet) return;
	const head = u.state.selection.main.head;
	if (head < t.from + 1 || head > t.to) queueMicrotask(() => replace(u.view));
});

const keys_ = Prec.highest(
	keymap.of([
		{ key: 'Tab', run: (view) => replace(view) },
		{ key: 'Enter', run: (view) => (replace(view), false) },
		// Escape stops the abbreviation but still reaches other handlers (Vim leaves insert mode).
		{ key: 'Escape', run: (view) => (view.state.field(tracked) && view.dispatch({ effects: untrack.of(null) }), false) }
	])
);

export const leanInput = [tracked, input, leave, keys_];
