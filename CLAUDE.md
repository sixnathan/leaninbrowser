# Notes for Claude

## Where things are
- Repo: github.com/sixnathan/leaninbrowser (public). Local: ~/Desktop/school/leaninbrowser.
- Live: https://lean.sixnathan.com, a Cloudflare Worker named `leaninbrowser` serving `dist/`
  (wrangler.jsonc). Deploy manually with `npm run deploy` (local wrangler OAuth login); there
  is no CI here.
- Sibling: ~/Desktop/school/infdesc (github.com/sixnathan/infdesc, https://infdesc.sixnathan.com),
  the Infinite Descent game. It reuses this repo's runtime and its Mathlib packs (see its
  CLAUDE.md).

## What it is, technically
- Lean 4.34.1 compiled to wasm32 (Emscripten), `lean --worker` as the LSP inside a web worker.
  Library files come in content-addressed .pack.gz files fetched on demand from a manifest.
- src/: page (main.js), LSP client (lean-service.js), worker, editor modes, settings, styles.
  scripts/build.mjs builds dist/; scripts/serve.mjs serves locally.
- src/editor-features.js: lean.nvim-style editing (block-aware indentation, Lean brackets without
  auto-closed ', completion, F12/gd, K, code actions on Mod-. / gra, ]d [d, processing gutter,
  "Type → with \r" in hovers). infdesc has a copy of the indent/bracket part (runtime/lean-editing.js).

## Lean server gotchas (wasm)
- Threads come from a pthread pool made up front; when it runs out Lean blocks forever (worker
  logs "thread pool exhausted"). 12 was exhausted by fast edits to a ~100-declaration file; now 24.
- Threads allocated above 2 GiB of wasm memory (large imports) come back negative from the Int32Array
  cleanup queue: src/lean-worker.js reaps with `thread >>> 0`, or finished threads never return to the
  pool and Lean exhausts it (fixed Dec 2026; before, ~3 threads leaked per declaration).
- -DElab.async=false is the default: 3-9x faster checks on 2 threads.
- Edits are held while a check is in flight, and requests wait until Lean is idle (exclusiveRequest).
- Files of ~300 declarations can still overflow a thread's native stack on edits (RangeError, a
  recursion over the command snapshot chain; the browser's worker stack size can't be raised). The
  watchdog restarts Lean (8 s, doubling up to 64 s while it keeps stalling).
- Debug knobs: ?debug&pool=N&j=N&D=opt=value. Browser tests used Playwright from infdesc's
  node_modules against `PORT=8799 node scripts/serve.mjs`.

## Mathlib in the browser (deployed Dec 2026)
- scripts/mathlib/: compiles Mathlib v4.34.1 (rev d13f23b) to wasm32 .olean files with this
  repo's own wasm Lean under Node, one worker thread per module sharing one compiled
  WebAssembly.Module. Work dir build/mathlib/ (gitignored): mathlib4/ checkout, tool/, lib/
  (outputs), logs/ (status.json, times.tsv, *.fail.log), out/ (packs from pack.mjs).
- Run: `node --stack-size=4000 scripts/mathlib/build.mjs [--target=…] [--priority=A,B]`, then
  `node scripts/mathlib/pack.mjs [--target=…] [--out=dir]`. EXTRA_ROOTS=Name=/dir adds source
  roots (infdesc uses it for GameKit). A full build takes ~2.5 h on the owner's machine.
- src/lean-service.js + src/header.js load only the packs a file's imports need,
  so files that don't import Mathlib pay nothing. scripts/build.mjs links build/mathlib/out/
  into dist/ when present.
- Known failure: Mathlib.GroupTheory.CoprodI compiles but its .olean can't be read back by the
  wasm Lean ("'unreachable' code was reached"), so PushoutI fails; deterministic, likely a
  32-bit reader issue. Nothing else depends on it. Same for RingTheory/Nullstellensatz.olean.private
  (blocks ModelTheory.Algebra.Ring.Definability); rebuilding gives byte-identical output.
- Full build done (Dec 2026): 10091/10095 built; build/mathlib/out holds the full pack (293 packs,
  2.17 GB gz, largest ~10 MB) and `npm run deploy` uploads it with dist/.
- `import Mathlib` loads a substitute root, scripts/mathlib/Mathlib.lean (Mathlib.Tactic + trig
  derivatives, ~3.5 GB peak with exact?): the real root imports everything and overruns wasm32's
  4 GB. Build it with `MATHLIB_ROOT=scripts/mathlib/Mathlib.lean` for build.mjs (--target=Mathlib
  builds just the subset and the root) and pack.mjs (still packs every module; the root goes last
  so only the final pack changes). main.js adds a note to "unknown identifier" under `import Mathlib`.
- With library imports the page starts Lean with a 128-worker pool and --tstack=1024: Mathlib keeps
  up to ~107 threads alive (exact?), and 8 MB stacks hit the 4 GB cap. Test files: Mathlib.Tactic
  with ring/linarith/omega/positivity/norm_num/simp/exact? checks in ~34 s cold, edits ~200 ms.
- wasm32 memory is capped at 4 GB: all of Mathlib.Tactic is ~3 GB of native .olean, so large
  imports are near the limit.

## Tests
- `npm run test:unit` (node:test, ~2 min): header parser fuzzed against Lean's own (needs elan;
  test/header-oracle.lean), ring buffer incl. two threads across the 2^31 counter wrap, library
  slicing, indent rule, and protocol.test.mjs: LeanServer against a simulated Lean on a virtual
  clock (hangs, crashes, held edits, import restarts). SEED=n reproduces a run.
- `npm run test:browser [-- url] [--browsers=chromium,firefox,webkit] [--suites=editor,imports,
  stress,fuzz,mathlib]`: real wasm Lean via Playwright; fuzz compares results after random edits
  with a fresh page given the same text. mathlib needs the packs (run it against the live site).
- WebKit: Lean's wasm crashes (unreachable / out of bounds) on fast edits to ~100-declaration files
  and on exact?; same on old builds. The page stops after 5 crashes in 30 s until the next edit.
- `lean --worker` never answers `initialize`: it must not be a pending request (the watchdog took
  idle silence for a hang and restarted Lean every 8 s; fixed Dec 2026).

## Owner's rules
- Don't write a README or user-facing docs; the owner writes those.
- Never commit tokens, .env files or the owner's email; secrets `git grep` before commits.
- Known open issue: Safari/WebKit aborts on proofs using `have` (upstream wasm issue).
