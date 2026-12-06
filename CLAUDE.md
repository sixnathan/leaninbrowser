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

## Mathlib in the browser (work in progress, not yet deployed or committed)
- scripts/mathlib/: compiles Mathlib v4.34.1 (rev d13f23b) to wasm32 .olean files with this
  repo's own wasm Lean under Node, one worker thread per module sharing one compiled
  WebAssembly.Module. Work dir build/mathlib/ (gitignored): mathlib4/ checkout, tool/, lib/
  (outputs), logs/ (status.json, times.tsv, *.fail.log), out/ (packs from pack.mjs).
- Run: `node --stack-size=4000 scripts/mathlib/build.mjs [--target=…] [--priority=A,B]`, then
  `node scripts/mathlib/pack.mjs [--target=…] [--out=dir]`. EXTRA_ROOTS=Name=/dir adds source
  roots (infdesc uses it for GameKit). A full build takes ~2.5 h on the owner's machine.
- src/lean-service.js + src/header.js (uncommitted) load only the packs a file's imports need,
  so files that don't import Mathlib pay nothing. scripts/build.mjs links build/mathlib/out/
  into dist/ when present.
- Known failure: Mathlib.GroupTheory.CoprodI compiles but its .olean can't be read back by the
  wasm Lean ("'unreachable' code was reached"), so PushoutI fails; deterministic, likely a
  32-bit reader issue. Nothing else depends on it.
- wasm32 memory is capped at 4 GB: all of Mathlib.Tactic is ~3 GB of native .olean, so large
  imports are near the limit.

## Owner's rules
- Don't write a README or user-facing docs; the owner writes those.
- Never commit tokens, .env files or the owner's email; secrets `git grep` before commits.
- Known open issue: Safari/WebKit aborts on proofs using `have` (upstream wasm issue).
