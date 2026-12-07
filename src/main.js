import '@fontsource/source-sans-3/400.css';
import '@fontsource/source-sans-3/600.css';
import '@fontsource/source-sans-3/700.css';
import '@fontsource/source-code-pro/400.css';
import '@fontsource/source-code-pro/600.css';
import './style.css';
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { syntaxHighlighting, HighlightStyle, indentOnInput } from '@codemirror/language';
import { setDiagnostics, lintGutter } from '@codemirror/lint';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { tags as t } from '@lezer/highlight';
import { lean } from './lean-mode.js';
import { bindSettings, leadingExtensions, trailingExtensions } from './settings.js';
import { LeanServer } from './lean-service.js';
import { importsOf } from './header.js';
import { leanFeatures, setProcessing } from './editor-features.js';
import { decodeShare, encodeShare } from './share.js';

const $ = (id) => document.getElementById(id);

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

// ---------- editor ----------
const highlight = HighlightStyle.define([
	{ tag: t.keyword, class: 'tok-kw' },
	{ tag: t.atom, class: 'tok-tac' },
	{ tag: t.comment, class: 'tok-comment' },
	{ tag: t.string, class: 'tok-str' },
	{ tag: t.number, class: 'tok-num' },
	{ tag: t.meta, class: 'tok-meta' },
	{ tag: t.typeName, class: 'tok-type' },
	{ tag: t.operator, class: 'tok-op' },
	{ tag: t.variableName, class: 'tok-var' }
]);

let server;
let docVersion = 0; // editor-side version, kept in step with the server's
const pendingFlush = { scheduled: false };

function flushChange() {
	pendingFlush.scheduled = false;
	server?.change(view.state.doc.toString());
	docVersion = server?.version ?? 0;
}

const onUpdate = EditorView.updateListener.of((u) => {
	if (u.docChanged) {
		document.body.classList.add('stale');
		if (!pendingFlush.scheduled) {
			pendingFlush.scheduled = true;
			queueMicrotask(flushChange);
		}
		window.history.replaceState(null, '', location.pathname);
	}
	if (u.selectionSet || u.docChanged) scheduleGoals();
});

function lspPos(state, pos) {
	const line = state.doc.lineAt(pos);
	return { line: line.number - 1, character: pos - line.from };
}
function cmPos(doc, p) {
	if (!p) return 0;
	const lineNo = Math.min(p.line + 1, doc.lines);
	const line = doc.line(Math.max(lineNo, 1));
	return Math.min(line.from + p.character, line.to);
}

const view = new EditorView({
	parent: $('editor'),
	state: EditorState.create({
		doc: SAMPLE,
		extensions: [
			...leadingExtensions(),
			lineNumbers(),
			highlightActiveLineGutter(),
			highlightActiveLine(),
			history(),
			drawSelection(),
			indentOnInput(),
			highlightSelectionMatches(),
			lintGutter(),
			lean,
			syntaxHighlighting(highlight),
			leanFeatures({ getServer: () => server, sync: flushChange, renderMarkdown, getDiagnostics: () => lastDiagnostics }),
			onUpdate,
			keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
			EditorState.tabSize.of(2),
			EditorView.theme({
				'&': { height: '100%', backgroundColor: 'var(--editor-bg)', color: 'var(--fg)' },
				'.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.6' },
				'.cm-gutters': { backgroundColor: 'var(--editor-bg)', color: 'var(--gutter)', border: 'none' },
				'.cm-activeLine': { backgroundColor: 'var(--line-hl)' },
				'.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--gutter-active)' },
				'&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'var(--sel)' },
				'.cm-panels': { backgroundColor: 'var(--side-bg)', color: 'var(--fg)' },
				'.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--border)' }
			}),
			...trailingExtensions()
		]
	})
});

// ---------- diagnostics ----------
const SEVERITY = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };
let shownVersion = -1;

let lastDiagnostics = [];

// Lean's message for an import it can't find, explained where the browser build is the reason.
// `import Mathlib` loads a part of Mathlib here (scripts/mathlib/Mathlib.lean): all of it doesn't fit
// in a browser tab. A name Lean can't find may live in the rest.
const SUBSET_NOTE = '\n\n(`import Mathlib` here loads Mathlib.Tactic and what it needs, most of Mathlib\'s algebra, analysis and number theory; all of Mathlib does not fit in a browser tab. If this name is from elsewhere in Mathlib, import its module directly.)';
const UNAVAILABLE = new Set(['Mathlib.GroupTheory.PushoutI', 'Mathlib.ModelTheory.Algebra.Ring.Definability', 'Mathlib.FieldTheory.AxGrothendieck']);
function explainImport(message) {
	const m = /^unknown module prefix '([^']+)'/.exec(message);
	if (!m) return message;
	const imports = importsOf(view.state.doc.toString());
	const missing = imports.find((i) => UNAVAILABLE.has(i));
	if (missing) return `${missing} is not available in the browser build of Mathlib (it fails to load in 32-bit Lean).`;
	return message;
}

function renderDiagnostics(diags, version, elapsed) {
	if (version < shownVersion || version !== server.version || server.held) return;
	shownVersion = version;
	const subset = importsOf(view.state.doc.toString()).includes('Mathlib');
	diags = diags.map((d) => {
		if (d.message.startsWith('unknown module prefix')) return { ...d, message: explainImport(d.message) };
		if (subset && /^unknown (identifier|constant|namespace)/i.test(d.message)) return { ...d, message: d.message + SUBSET_NOTE };
		return d;
	});
	lastDiagnostics = diags;
	const doc = view.state.doc;
	const items = diags
		.map((d) => {
			const from = cmPos(doc, d.range.start);
			let to = cmPos(doc, d.range.end);
			if (to <= from) to = Math.min(from + 1, doc.length);
			return { ...d, from, to, sev: SEVERITY[d.severity] ?? 'info' };
		})
		.sort((a, b) => a.from - b.from);
	view.dispatch(
		setDiagnostics(
			view.state,
			items.map((d) => ({ from: d.from, to: d.to, severity: d.sev === 'hint' ? 'info' : d.sev, message: d.message }))
		)
	);
	$('diag-count').textContent = items.length;
	const list = $('diagnostics');
	if (!items.length) {
		list.innerHTML = '<div class="all-good">Everything is looking good!</div>';
	} else {
		list.replaceChildren(
			...items.map((d) => {
				const li = document.createElement('li');
				const b = document.createElement('button');
				b.className = `diag diag-${d.sev}`;
				const msg = document.createElement('span');
				msg.className = 'diag-msg';
				msg.textContent = d.message;
				const loc = document.createElement('span');
				loc.className = 'diag-loc';
				loc.textContent = ` [Ln ${d.range.start.line + 1}, Col ${d.range.start.character + 1}]`;
				b.append(msg, loc);
				b.onclick = () => {
					view.dispatch({ selection: { anchor: d.from, head: d.to }, scrollIntoView: true });
					view.focus();
				};
				li.append(b);
				return li;
			})
		);
	}
}

function renderProcessing(processing, version, done, elapsed) {
	window.__lastProc = { version, done, n: processing.length, at: Math.round(performance.now()) };
	if (version !== server.version || server.held) return;
	view.dispatch({ effects: setProcessing.of(done ? [] : processing.map((p) => p.range)) });
	if (done) {
		document.body.classList.remove('stale');
		$('status').textContent = elapsed == null ? 'ready' : `checked in ${Math.round(elapsed)} ms`;
		$('status').dataset.kind = 'done';
		(window.__doneAt ??= {})[version] = elapsed;
		scheduleGoals(0);
	} else {
		$('status').textContent = 'checking…';
		$('status').dataset.kind = 'busy';
	}
}

// ---------- goals at the cursor ----------
let goalTimer;
let goalSeq = 0;
function scheduleGoals(delay = 40) {
	clearTimeout(goalTimer);
	goalTimer = setTimeout(updateGoals, delay);
}

async function updateGoals() {
	if (!server?.worker) return;
	const seq = ++goalSeq;
	const head = view.state.selection.main.head;
	const { line, character } = lspPos(view.state, head);
	const box = $('goals');
	$('goal-pos').textContent = `Ln ${line + 1}, Col ${character + 1}`;
	try {
		const [g, tg] = await Promise.all([
			server.goals(line, character).catch(() => null),
			server.termGoal(line, character).catch(() => null)
		]);
		if (seq !== goalSeq) return;
		const parts = [];
		if (g && Array.isArray(g.goals)) {
			if (g.goals.length === 0) parts.push(note('Goals accomplished', 'done'));
			g.goals.forEach((goal, i) => parts.push(goalBlock(g.goals.length > 1 ? `Goal ${i + 1} of ${g.goals.length}` : 'Goal', goal)));
		}
		if (tg?.goal) parts.push(goalBlock('Expected type', tg.goal));
		if (!parts.length) parts.push(note('No goals at the cursor.'));
		box.replaceChildren(...parts);
	} catch {}
}

function note(text, kind = '') {
	const p = document.createElement('p');
	p.className = `note ${kind}`;
	p.textContent = text;
	return p;
}

function goalBlock(title, text) {
	const wrap = document.createElement('section');
	wrap.className = 'goal';
	const h = document.createElement('h3');
	h.textContent = title;
	const pre = document.createElement('pre');
	for (const line of text.split('\n')) {
		const span = document.createElement('span');
		span.className = line.startsWith('⊢') ? 'goal-target' : line.startsWith('case ') ? 'goal-case' : 'goal-hyp';
		span.textContent = line + '\n';
		pre.append(span);
	}
	wrap.append(h, pre);
	return wrap;
}

function inline(el, text) {
	text.split(/(`[^`]+`)/g).forEach((seg) => {
		if (seg.startsWith('`') && seg.endsWith('`') && seg.length > 1) {
			const c = document.createElement('code');
			c.textContent = seg.slice(1, -1);
			el.append(c);
		} else {
			seg.split(/(\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g).forEach((piece) => {
				const strong = piece.match(/^\*\*([^*]+)\*\*$/);
				const em = !strong && piece.match(/^\*([^*]+)\*$/);
				if (strong || em) {
					const e = document.createElement(strong ? 'strong' : 'em');
					e.textContent = (strong ?? em)[1];
					el.append(e);
				} else if (piece) el.append(piece);
			});
		}
	});
}

function renderMarkdown(md) {
	const frag = document.createDocumentFragment();
	const parts = md.split(/```(?:lean4?|)\n?([\s\S]*?)```/g);
	parts.forEach((part, i) => {
		if (i % 2 === 1) {
			const pre = document.createElement('pre');
			pre.textContent = part.replace(/\n$/, '');
			frag.append(pre);
		} else if (part.trim()) {
			// Paragraphs, bullet lists and rules: enough for Lean's doc strings.
			let para = [];
			let list = null;
			const endPara = () => {
				if (para.length) {
					const p = document.createElement('p');
					inline(p, para.join(' '));
					frag.append(p);
				}
				para = [];
			};
			for (const line of part.split('\n')) {
				const bullet = line.match(/^\s*[*+-] (.*)$/);
				if (/^\s*([*-_])\s*\1\s*\1[\s*_-]*$/.test(line)) {
					endPara();
					list = null;
				} else if (bullet) {
					endPara();
					if (!list) frag.append((list = document.createElement('ul')));
					const li = document.createElement('li');
					inline(li, bullet[1]);
					list.append(li);
				} else if (!line.trim()) {
					endPara();
					list = null;
				} else if (list && /^\s{2,}/.test(line)) {
					inline(list.lastChild, ' ' + line.trim());
				} else {
					list = null;
					para.push(line.trim());
				}
			}
			endPara();
		}
	});
	return frag;
}

// ---------- panels ----------
function dragger(handle, axis, onMove) {
	handle.addEventListener('pointerdown', (e) => {
		e.preventDefault();
		handle.setPointerCapture(e.pointerId);
		document.body.classList.add('dragging');
		const move = (ev) => onMove(axis === 'x' ? ev.clientX : ev.clientY);
		const up = () => {
			handle.removeEventListener('pointermove', move);
			document.body.classList.remove('dragging');
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener('pointerup', up, { once: true });
	});
}
const shell = $('shell');
dragger($('split-x'), 'x', (x) => {
	const r = shell.getBoundingClientRect();
	const pct = Math.min(80, Math.max(30, ((x - r.left) / r.width) * 100));
	shell.style.setProperty('--left', `${pct}%`);
});
const leftCol = $('left');
dragger($('split-y'), 'y', (y) => {
	const r = leftCol.getBoundingClientRect();
	const px = Math.min(r.height - 120, Math.max(80, r.bottom - y));
	leftCol.style.setProperty('--bottom', `${px}px`);
});

// ---------- share ----------
$('share').onclick = async () => {
	const hash = await encodeShare(view.state.doc.toString());
	const url = `${location.origin}${location.pathname}#${hash}`;
	window.history.replaceState(null, "", url);
	try {
		await navigator.clipboard.writeText(url);
		flash($('share'), 'Copied!');
	} catch {
		flash($('share'), 'Link in address bar');
	}
};
function flash(btn, text) {
	const old = btn.textContent;
	btn.textContent = text;
	btn.classList.add('copied');
	setTimeout(() => {
		btn.textContent = old;
		btn.classList.remove('copied');
	}, 1600);
}
$('reset').onclick = () => {
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: SAMPLE } });
};

// ---------- startup ----------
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
	if (location.hash.length > 1) {
		try {
			const text = await decodeShare(location.hash.slice(1));
			view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
		} catch {}
	}
	const missing = unsupported();
	if (missing.length) {
		$('loading-text').textContent = `This browser is missing: ${missing.join(', ')}.`;
		document.body.classList.add('failed');
		return;
	}
	const mb = (n) => (n / 1e6).toFixed(0);
	server = new LeanServer({
		base: document.body.dataset.lean,
		workerUrl: document.body.dataset.worker,
		onProgress(got, total, what) {
			const text = got < total ? `Downloading ${what} · ${mb(got)} / ${mb(total)} MB` : 'Starting Lean…';
			if (document.body.classList.contains('loaded')) {
				// A restart for new imports: the editor stays up, the status line reports progress.
				$('status').textContent = text;
				$('status').dataset.kind = 'busy';
				return;
			}
			$('loading-bar').style.width = `${(100 * got) / total}%`;
			$('loading-text').textContent = text;
		},
		onDiagnostics: renderDiagnostics,
		onProcessing: renderProcessing,
		onLog: (line) => console.debug('[lean]', line),
		onRestart: (why) => {
			console.info('restarting Lean:', why);
			$('status').textContent = 'restarting Lean…';
			shownVersion = -1;
		},
		onGiveUp: (why) => {
			console.info('Lean keeps crashing:', why);
			const safari = /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent);
			$('status').textContent = safari
				? 'Lean keeps crashing on this file in Safari (a Safari bug); it tries again when you edit. Chrome and Firefox are not affected.'
				: 'Lean keeps crashing on this file; it tries again when you edit.';
		}
	});
	window.__lean = server;
	try {
		const t0 = performance.now();
		await server.start(view.state.doc.toString());
		window.__leanTimings = { ...server.timings, started: performance.now() - t0 };
		$('version').textContent = `Lean ${server.lean}`;
		document.body.classList.add('loaded');
	} catch (error) {
		console.error(error);
		$('loading-text').textContent = `Could not start Lean: ${error.message}`;
		document.body.classList.add('failed');
	}
}

window.__leanView = view;
// The diagnostics on screen (test/browser/ compares them between pages).
Object.defineProperty(window, '__leanDiagnostics', { get: () => lastDiagnostics });
bindSettings(view, $);
start();
