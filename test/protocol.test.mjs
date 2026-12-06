// The page's side of the Lean protocol (LeanServer in src/lean-service.js), driven by a random
// editor against a simulated Lean on a virtual clock. The simulated Lean checks the rules the real
// one needs kept, and the run ends with Lean holding exactly the editor's text.
//
// Rules (each was a real hang or wrong result in the browser):
//  - one version is checked at a time: no new text while a check is running;
//  - requests go only to an idle Lean, and no new text arrives while one is unanswered;
//  - text sent to a running Lean never changes its imports (it would re-import in place, from
//    library files the page has already freed); new imports mean a fresh Lean;
//  - versions only go up within one Lean.
// Lean may also hang (the watchdog has to restart it), crash, or answer with errors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, rng, SEED } from './helpers.mjs';

// ---- virtual clock ----
let now = 0;
let timers = [];
let nextTimer = 1;
const realImmediate = setImmediate;
const clock = {
	setTimeout: (fn, ms = 0, ...a) => (timers.push({ id: nextTimer, at: now + Math.max(0, ms), fn: () => fn(...a) }), nextTimer++),
	setInterval: (fn, ms = 0) => (timers.push({ id: nextTimer, at: now + ms, every: Math.max(1, ms), fn }), nextTimer++),
	clear: (id) => (timers = timers.filter((t) => t.id !== id))
};
globalThis.setTimeout = clock.setTimeout;
globalThis.setInterval = clock.setInterval;
globalThis.clearTimeout = clock.clear;
globalThis.clearInterval = clock.clear;
Object.defineProperty(globalThis, 'performance', { value: { now: () => now }, configurable: true, writable: true });
globalThis.location = new URL('http://localhost/');
const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise((r) => realImmediate(r));
};
async function advanceTo(t) {
	for (;;) {
		await settle();
		timers.sort((a, b) => a.at - b.at || a.id - b.id);
		const next = timers[0];
		if (!next || next.at > t) break;
		now = next.at;
		if (next.every) next.at += next.every;
		else timers.shift();
		next.fn();
	}
	now = Math.max(now, t);
	await settle();
}

const { LeanServer } = await load('lean-service.js');
const { headerKey } = await load('header.js');

// ---- simulated Lean ----
function run(seed, { steps = 120, hang = 0.004, crash = 0.003 } = {}) {
	const r = rng(seed);
	const violations = [];
	const procs = [];
	const faults = { hangs: 0, crashes: 0 };
	let current = null;
	const server = new LeanServer({ base: '/', workerUrl: '/w.js' });
	const rescues = [];
	server.onRestart = (why) => why !== 'the imports changed' && rescues.push(why);
	const violate = (what) => violations.push(`t=${now} proc ${current?.n}: ${what}`);

	server.download = () => new Promise((resolve) => clock.setTimeout(() => resolve({}), r.int(0, 400)));
	server.launch = () =>
		new Promise((resolve) => {
			const proc = { n: procs.length, alive: true, text: null, header: null, checking: null, version: 0, requests: new Map(), silent: false };
			procs.push(proc);
			current = proc;
			const worker = { terminate: () => (proc.alive = false), postMessage() {} };
			proc.worker = worker;
			clock.setTimeout(() => resolve(worker), r.int(0, 200));
		});
	// Messages go through the worker's own handlers, as in the browser: a terminated worker says
	// nothing more, but one that was replaced without being terminated still can.
	const post = (proc, data) => proc.alive && proc.worker.onmessage?.({ data });
	const reply = (proc, msg, delay) =>
		clock.setTimeout(() => {
			if (!proc.silent) post(proc, { type: 'lsp', text: JSON.stringify(msg) });
		}, delay);

	server.send = (msg) => {
		const proc = current;
		if (!proc || !proc.alive) return;
		if (proc.silent) return; // hung: hears nothing, says nothing
		if (msg.method === 'textDocument/didOpen' || msg.method === 'textDocument/didChange') {
			const { version } = msg.params.textDocument;
			const text = msg.params.textDocument.text ?? msg.params.contentChanges?.[0]?.text;
			if (proc.checking !== null) violate(`version ${version} arrived while ${proc.checking} was being checked`);
			if (proc.requests.size) violate(`version ${version} arrived while requests ${[...proc.requests.keys()]} were unanswered`);
			if (version <= proc.version) violate(`version went from ${proc.version} to ${version}`);
			if (msg.method === 'textDocument/didOpen') proc.header = headerKey(text);
			else if (headerKey(text) !== proc.header) violate(`text with other imports (${headerKey(text)} vs ${proc.header}) sent to a running Lean`);
			proc.text = text;
			proc.version = version;
			proc.checking = version;
			if (r.chance(hang)) {
				faults.hangs++;
				proc.silent = true;
				return;
			}
			if (r.chance(crash)) {
				faults.crashes++;
				// A crash arrives as an exit and as error events, in some order.
				clock.setTimeout(() => {
					if (!proc.alive) return;
					// All three are already queued: terminating the worker doesn't take them back.
					const w = proc.worker;
					const events = [() => w.onmessage?.({ data: { type: 'exit', code: 1 } }), () => w.onerror?.({ message: 'Uncaught RangeError' }), () => w.onerror?.({ message: 'Uncaught [object ErrorEvent]' })];
					for (const e of r.chance(0.5) ? events : events.reverse()) e();
				}, r.int(0, 300));
				return;
			}
			const took = r.chance(0.1) ? r.int(1000, 6000) : r.int(1, 300);
			if (took > 100) reply(proc, { method: '$/lean/fileProgress', params: { textDocument: { version }, processing: [{ range: {} }] } }, 50);
			clock.setTimeout(() => {
				if (!proc.alive || proc.silent) return;
				proc.checking = null;
				post(proc, { type: 'lsp', text: JSON.stringify({ method: 'textDocument/publishDiagnostics', params: { version, diagnostics: [] } }) });
				post(proc, { type: 'lsp', text: JSON.stringify({ method: '$/lean/fileProgress', params: { textDocument: { version }, processing: [] } }) });
				if (proc.version === version) post(proc, { type: 'library-dropped' });
			}, took);
		} else if (msg.method === '$/cancelRequest') {
			const id = msg.params.id;
			if (proc.requests.has(id)) {
				proc.requests.delete(id);
				reply(proc, { id, error: { code: -32800, message: 'cancelled' } }, r.int(0, 50));
			}
		} else if (msg.id !== undefined && msg.method) {
			if (msg.method === 'initialize') return; // like `lean --worker`: read, never answered
			if (proc.checking !== null) violate(`request ${msg.method} sent while version ${proc.checking} was being checked`);
			proc.requests.set(msg.id, msg.method);
			const id = msg.id;
			clock.setTimeout(() => {
				if (!proc.requests.has(id)) return;
				proc.requests.delete(id);
				if (r.chance(0.1)) reply(proc, { id, error: { code: -32603, message: 'internal error' } }, 0);
				else reply(proc, { id, result: msg.method === 'textDocument/completion' ? { items: [] } : null }, 0);
			}, r.int(1, 400));
		}
	};

	return { r, server, violations, procs, faults, rescues, current: () => current };
}

// ---- the editor ----
const LINES = ['example : 1 = 1 := rfl', 'theorem t (p : Prop) (hp : p) : p := by', '  exact hp', 'def x := 3', '#eval x'];
const IMPORTS = ['import Std.Data.HashMap', 'import Mathlib.Tactic', 'import Std'];

async function session(seed, opts) {
	now = 0;
	timers = [];
	const sim = run(seed, opts);
	const { r, server } = sim;
	let text = '-- hello\n' + LINES.join('\n') + '\n';
	const requests = [];
	await Promise.race([server.start(text), advanceTo(2000)]);
	await advanceTo(now + 2000);
	for (let i = 0; i < (opts?.steps ?? 120); i++) {
		const roll = r.next();
		if (roll < 0.45) {
			// type or delete in the body
			const lines = text.split('\n');
			const k = r.int(Math.min(lines.length - 1, (text.match(/^import .*\n/gm) ?? []).length), lines.length - 1);
			lines[k] = r.chance(0.7) ? lines[k] + r.pick(['a', ' ', '1', ')', 'x']) : lines[k].slice(0, -1);
			text = lines.join('\n');
			server.change(text);
		} else if (roll < 0.53) {
			// add or remove an import line, a character at a time sometimes
			const has = text.match(/^import .*\n/m);
			if (has && r.chance(0.5)) text = text.replace(has[0], '');
			else {
				const line = r.pick(IMPORTS) + '\n';
				if (r.chance(0.5)) {
					for (let c = 1; c <= line.length; c++) {
						server.change(line.slice(0, c) + text);
						await advanceTo(now + r.int(10, 120));
					}
				}
				text = line + text;
			}
			server.change(text);
		} else if (roll < 0.75) {
			const ctl = r.chance(0.3) ? new AbortController() : null;
			const pick = r.int(0, 3);
			const p = [() => server.hover(0, 1, ctl?.signal), () => server.goals(1, 2), () => server.completion(1, 3, ctl?.signal), () => server.definition(2, 1)][pick]();
			const entry = { settled: false };
			p.then(
				() => (entry.settled = true),
				() => (entry.settled = true)
			);
			requests.push(entry);
			if (ctl) clock.setTimeout(() => ctl.abort(), r.int(0, 300));
		}
		await advanceTo(now + (r.chance(0.2) ? r.int(500, 3000) : r.int(5, 120)));
	}
	// Stop typing; give Lean (and any restarts and watchdog recoveries) time to settle.
	await advanceTo(now + 200000);
	return { ...sim, text, requests };
}

test('random sessions keep the protocol and end with Lean holding the editor text', async () => {
	const runs = Number(process.env.SESSIONS ?? 300);
	const total = { hangs: 0, crashes: 0, starts: 0, requests: 0 };
	for (let k = 0; k < runs; k++) {
		const seed = SEED + k;
		const { server, violations, current, text, requests, procs, faults, rescues } = await session(seed);
		total.hangs += faults.hangs;
		total.crashes += faults.crashes;
		total.starts += procs.length;
		total.requests += requests.length;
		const lean = current();
		const ctx = `seed ${seed} (SEED=${seed} node --test test/protocol.test.mjs; ${procs.length} Lean starts)`;
		assert.deepEqual(violations.slice(0, 3), [], ctx);
		assert.ok(lean?.alive, `${ctx}: no Lean running at the end`);
		assert.equal(procs.filter((q) => q.alive).length, 1, `${ctx}: ${procs.filter((q) => q.alive).length} Leans left running`);
		assert.ok(rescues.length <= faults.hangs + faults.crashes, `${ctx}: ${rescues.length} restarts for ${faults.hangs + faults.crashes} faults: ${rescues.join('; ')}`);
		assert.equal(lean.text, text, `${ctx}: Lean's text differs from the editor's`);
		assert.equal(lean.header, headerKey(text), `${ctx}: Lean runs with other imports than the editor's`);
		assert.equal(lean.checking, null, `${ctx}: Lean never finished checking`);
		assert.equal(requests.filter((q) => !q.settled).length, 0, `${ctx}: requests never settled`);
		let idle = false;
		server.idle().then(() => (idle = true));
		await settle();
		assert.ok(idle, `${ctx}: idle() never resolves`);
	}
	console.log(`  ${runs} sessions: ${total.starts} Lean starts, ${total.hangs} hangs and ${total.crashes} crashes recovered from, ${total.requests} requests`);
	if (runs >= 100) assert.ok(total.hangs > 0 && total.crashes > 0, 'the faults never happened, so recovery went untested');
});

test('sessions without faults never restart Lean except for new imports', async () => {
	for (let k = 0; k < 100; k++) {
		const seed = SEED + 10000 + k;
		const { violations, procs, text } = await session(seed, { hang: 0, crash: 0 });
		assert.deepEqual(violations.slice(0, 3), [], `seed ${seed}`);
		// Every Lean after the first was started for a different header than the one before it.
		for (let i = 1; i < procs.length; i++) assert.notEqual(procs[i].header, procs[i - 1].header, `seed ${seed}: Lean ${i} restarted without an import change`);
		assert.equal(procs.at(-1).text, text, `seed ${seed}`);
	}
});

test('a file that crashes Lean every time stops after a few restarts and retries on the next edit', async () => {
	now = 0;
	timers = [];
	const sim = run(SEED, { hang: 0, crash: 1 });
	let gaveUp = 0;
	sim.server.onGiveUp = () => gaveUp++;
	sim.server.start('example : 1 = 1 := rfl\n');
	await advanceTo(120000);
	const starts = sim.procs.length;
	assert.equal(gaveUp, 1, 'gave up once');
	assert.ok(starts <= 6, `${starts} starts before giving up`);
	await advanceTo(now + 600000);
	assert.equal(sim.procs.length, starts, 'kept restarting while nobody edited');
	sim.server.change('example : 2 = 2 := rfl\n');
	await advanceTo(now + 1000);
	assert.ok(sim.procs.length > starts, 'an edit did not try again');
});
