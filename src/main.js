import './style.css';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { syntaxHighlighting, HighlightStyle, bracketMatching, indentOnInput } from '@codemirror/language';
import { setDiagnostics, lintGutter } from '@codemirror/lint';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { searchKeymap } from '@codemirror/search';
import { tags as t } from '@lezer/highlight';
import { lean, abbreviations } from './lean-mode.js';
import { LeanService } from './lean-service.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const barEl = $('bar');
const outEl = $('messages');
const cursorEl = $('at-cursor');
const timingEl = $('timing');

const SAMPLE = `def fib : Nat → Nat
  | 0 => 0
  | 1 => 1
  | n + 2 => fib n + fib (n + 1)

#eval (List.range 12).map fib

#check @List.map

theorem add_comm' (a b : Nat) : a + b = b + a := by
  omega

example (p q : Prop) (hp : p) (hq : q) : p ∧ q := by
  constructor
  · exact hp

def greeting : String := 42
`;

const highlight = HighlightStyle.define([
	{ tag: t.keyword, class: 'tok-kw' },
	{ tag: t.atom, class: 'tok-tac' },
	{ tag: t.comment, class: 'tok-comment' },
	{ tag: t.string, class: 'tok-str' },
	{ tag: t.number, class: 'tok-num' },
	{ tag: t.meta, class: 'tok-meta' },
	{ tag: t.typeName, class: 'tok-type' },
	{ tag: t.operator, class: 'tok-op' }
]);

const abbrevInput = EditorView.inputHandler.of((view, from, to, text) => {
	if (!/^[\s()[\]{},;:]$/.test(text)) return false;
	const line = view.state.doc.lineAt(from);
	const before = line.text.slice(0, from - line.from);
	const m = before.match(/\\([^\s\\]+)$/);
	if (!m || !(m[1] in abbreviations)) return false;
	const start = from - m[0].length;
	const sym = abbreviations[m[1]];
	view.dispatch({
		changes: { from: start, to, insert: sym + text },
		selection: { anchor: start + sym.length + text.length },
		userEvent: 'input.type'
	});
	return true;
});

let debounce;
const onChange = EditorView.updateListener.of((u) => {
	if (u.docChanged) {
		clearTimeout(debounce);
		debounce = setTimeout(runCheck, 120);
		markStale();
	}
	if (u.selectionSet || u.docChanged) renderCursor();
});

const view = new EditorView({
	parent: $('editor'),
	state: EditorState.create({
		doc: SAMPLE,
		extensions: [
			lineNumbers(),
			highlightActiveLineGutter(),
			highlightActiveLine(),
			history(),
			drawSelection(),
			indentOnInput(),
			bracketMatching(),
			closeBrackets(),
			lintGutter(),
			lean,
			syntaxHighlighting(highlight),
			abbrevInput,
			onChange,
			keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
			EditorState.tabSize.of(2),
			EditorView.theme({ '&': { height: '100%' } })
		]
	})
});

// Lean reports 1-based lines and code-point columns; CodeMirror uses UTF-16 offsets.
function toOffset(doc, pos) {
	if (!pos) return null;
	const lineNo = Math.min(Math.max(pos.line, 1), doc.lines);
	const line = doc.line(lineNo);
	let off = 0;
	let col = 0;
	for (const ch of line.text) {
		if (col >= pos.column) break;
		off += ch.length;
		col++;
	}
	return line.from + off;
}

let lastResult = null;
let lastDoc = null;

function messageRanges(doc, messages) {
	return messages.map((m) => {
		const from = toOffset(doc, m.pos);
		let to = toOffset(doc, m.endPos);
		if (to == null || to <= from) to = Math.min(from + 1, doc.length);
		return { ...m, from, to };
	});
}

const SEVERITY = { error: 'error', warning: 'warning', information: 'info' };

function render(result) {
	const doc = view.state.doc;
	lastDoc = doc;
	const msgs = messageRanges(doc, result.messages).sort((a, b) => a.from - b.from);
	lastResult = { ...result, messages: msgs };
	view.dispatch(
		setDiagnostics(
			view.state,
			msgs.map((m) => ({
				from: m.from,
				to: m.to,
				severity: SEVERITY[m.severity] ?? 'info',
				message: m.data
			}))
		)
	);
	outEl.replaceChildren(...msgs.map(messageNode));
	if (result.stdout.trim()) {
		const pre = document.createElement('pre');
		pre.className = 'stdout';
		pre.textContent = result.stdout;
		outEl.append(pre);
	}
	if (result.crash) {
		const pre = document.createElement('pre');
		pre.className = 'msg-error crash';
		pre.textContent = `Lean stopped: ${result.crash}`;
		outEl.append(pre);
	}
	if (!msgs.length && !result.stdout.trim() && !result.crash) {
		const p = document.createElement('p');
		p.className = 'empty';
		p.textContent = 'No messages.';
		outEl.append(p);
	}
	const errors = msgs.filter((m) => m.severity === 'error').length;
	setStatus(errors ? `${errors} error${errors > 1 ? 's' : ''}` : 'No errors', errors ? 'bad' : 'good');
	timingEl.textContent = `checked in ${Math.round(result.total)} ms`;
	timingEl.title = `Lean ${Math.round(result.ms)} ms · waiting for a warm worker ${Math.round(result.wait)} ms`;
	document.body.classList.remove('stale');
	renderCursor();
}

function messageNode(m) {
	const el = document.createElement('div');
	el.className = `msg msg-${m.severity}`;
	const head = document.createElement('button');
	head.className = 'msg-head';
	head.textContent = `${m.pos.line}:${m.pos.column + 1}  ${m.severity === 'information' ? 'info' : m.severity}`;
	head.onclick = () => {
		view.dispatch({ selection: { anchor: m.from, head: m.to }, scrollIntoView: true });
		view.focus();
	};
	const body = document.createElement('pre');
	body.textContent = m.data;
	el.append(head, body);
	return el;
}

function renderCursor() {
	if (!lastResult || lastDoc !== view.state.doc) {
		cursorEl.replaceChildren();
		return;
	}
	const head = view.state.selection.main.head;
	const line = view.state.doc.lineAt(head);
	const here = lastResult.messages.filter((m) => {
		const startLine = view.state.doc.lineAt(m.from).number;
		const endLine = view.state.doc.lineAt(m.to).number;
		return line.number >= startLine && line.number <= endLine;
	});
	cursorEl.replaceChildren(...here.map(messageNode));
	cursorEl.parentElement.hidden = here.length === 0;
	for (const el of outEl.querySelectorAll('.msg')) el.classList.remove('here');
}

function setStatus(text, kind = '') {
	statusEl.textContent = text;
	statusEl.dataset.kind = kind;
}

function markStale() {
	document.body.classList.add('stale');
}

let service;

async function runCheck() {
	if (!service?.wasmModule) return;
	const source = view.state.doc.toString();
	try {
		const result = await service.check(source);
		if (view.state.doc.toString() === source) render(result);
	} catch (error) {
		if (error.superseded) return;
		console.error(error);
		setStatus(`Lean failed: ${error.message}`, 'bad');
	}
}

function unsupported() {
	const missing = [];
	if (!globalThis.crossOriginIsolated) missing.push('cross-origin isolation');
	if (typeof SharedArrayBuffer === 'undefined') missing.push('SharedArrayBuffer');
	if (typeof DecompressionStream === 'undefined') missing.push('DecompressionStream');
	if (!WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 8, 1, 6, 0, 6, 64, 25, 11, 11])))
		missing.push('WebAssembly exceptions');
	return missing;
}

async function start() {
	const missing = unsupported();
	if (missing.length) {
		setStatus(`This browser is missing: ${missing.join(', ')}`, 'bad');
		return;
	}
	const mb = (n) => (n / 1e6).toFixed(0);
	service = new LeanService({
		base: document.body.dataset.lean,
		workerUrl: document.body.dataset.worker,
		onProgress(got, total) {
			barEl.style.width = `${(100 * got) / total}%`;
			setStatus(got < total ? `Downloading Lean · ${mb(got)} / ${mb(total)} MB` : 'Starting Lean…');
		},
		onState(s) {
			if (s === 'checking' || s === 'warming') setStatus('Checking…', 'busy');
		}
	});
	try {
		const timings = await service.load();
		window.__leanTimings = timings;
		document.body.classList.add('loaded');
		$('version').textContent = `Lean ${service.lean}`;
		await runCheck();
	} catch (error) {
		console.error(error);
		setStatus(`Could not start Lean: ${error.message}`, 'bad');
	}
}

window.__leanView = view;
window.__leanService = () => service;
start();
