// Editor preferences, kept in localStorage and applied through CodeMirror compartments.
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { vim, Vim } from '@replit/codemirror-vim';
import { leanInput } from './abbrev.js';

const KEY = 'settings';
const DEFAULTS = { theme: 'system', keymap: 'default', fontSize: 14, leanInput: true, wrap: false };

export const settings = { ...DEFAULTS, ...safeParse(localStorage.getItem(KEY)) };
// Older pages stored only the theme.
if (!localStorage.getItem(KEY) && localStorage.getItem('theme')) settings.theme = localStorage.getItem('theme');

function safeParse(s) {
	try {
		return JSON.parse(s) ?? {};
	} catch {
		return {};
	}
}

const keymapC = new Compartment();
const inputC = new Compartment();
const wrapC = new Compartment();
const fontC = new Compartment();

Vim.defineEx('write', 'w', () => {});
Vim.defineEx('quit', 'q', () => {});

// The unnamed register shares the system clipboard, like Vim's clipboard=unnamedplus: yanks and
// deletes are copied out, and text copied elsewhere becomes what `p` pastes. Reading the
// clipboard needs permission, so it is only read where the browser has already granted it
// (otherwise every paste would prompt); Cmd/Ctrl+V still pastes the clipboard as usual.
const registers = Vim.getRegisterController();
let lastWritten = null;
const pushText = registers.pushText.bind(registers);
registers.pushText = (name, operator, text, linewise, blockwise) => {
	pushText(name, operator, text, linewise, blockwise);
	if (name && name !== '"') return;
	lastWritten = registers.unnamedRegister.toString();
	navigator.clipboard?.writeText(lastWritten).catch(() => {});
};
async function pullClipboard() {
	try {
		if ((await navigator.permissions.query({ name: 'clipboard-read' })).state !== 'granted') return;
		const text = await navigator.clipboard.readText();
		if (text && text !== lastWritten) {
			lastWritten = text;
			registers.unnamedRegister.setText(text, text.endsWith('\n'));
		}
	} catch {}
}
addEventListener('focus', pullClipboard);
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && pullClipboard());

const keymapExt = () => (settings.keymap === 'vim' ? vim({ status: true }) : []);
const inputExt = () => (settings.leanInput ? leanInput : []);
const wrapExt = () => (settings.wrap ? EditorView.lineWrapping : []);
const fontExt = () => EditorView.theme({ '&': { fontSize: `${settings.fontSize}px` } });

// Vim has to come before the other keymaps, so its compartment goes first in the editor's extensions.
export const leadingExtensions = () => [keymapC.of(keymapExt())];
export const trailingExtensions = () => [inputC.of(inputExt()), wrapC.of(wrapExt()), fontC.of(fontExt())];

const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
	const dark = settings.theme === 'dark' || (settings.theme === 'system' && darkQuery.matches);
	document.documentElement.classList.toggle('dark', dark);
	localStorage.setItem('theme', settings.theme);
}
darkQuery.addEventListener('change', applyTheme);
applyTheme();

export function bindSettings(view, $) {
	const dialog = $('settings');
	const save = () => localStorage.setItem(KEY, JSON.stringify(settings));
	const reconfigure = () =>
		view.dispatch({
			effects: [
				keymapC.reconfigure(keymapExt()),
				inputC.reconfigure(inputExt()),
				wrapC.reconfigure(wrapExt()),
				fontC.reconfigure(fontExt())
			]
		});
	const sync = () => {
		for (const el of dialog.querySelectorAll('[data-setting]')) {
			const v = settings[el.dataset.setting];
			if (el.type === 'checkbox') el.checked = !!v;
			else if (el.type === 'radio') el.checked = el.value === String(v);
			else el.value = String(v);
		}
	};
	dialog.addEventListener('change', (e) => {
		const el = e.target;
		const name = el.dataset.setting;
		if (!name) return;
		if (el.type === 'checkbox') settings[name] = el.checked;
		else if (name === 'fontSize') settings[name] = Number(el.value);
		else settings[name] = el.value;
		save();
		if (name === 'theme') applyTheme();
		else reconfigure();
	});
	$('settings-open').onclick = () => {
		sync();
		dialog.showModal();
	};
	$('settings-close').onclick = () => dialog.close();
	dialog.addEventListener('click', (e) => {
		if (e.target === dialog) dialog.close();
	});
	dialog.addEventListener('close', () => view.focus());
}


