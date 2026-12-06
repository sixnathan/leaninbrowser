-- Lean's own header parser (the one the language server uses), for test/header.test.mjs.
-- Prints one JSON line per file: whether parsing failed, `prelude`, and the imports.
import Lean
open Lean Elab

def main (files : List String) : IO Unit := do
  for f in files do
    let input ← IO.FS.readFile f
    let ictx := Parser.mkInputContext input f
    let (hdr, _, msgs) ← Parser.parseHeader ictx
    let prelude := !hdr.raw[1].isNone
    let imports := (HeaderSyntax.imports hdr (includeInit := false)).map (·.module.toString (escape := false))
    IO.println (Json.compress (Json.mkObj [("errors", toJson msgs.hasErrors), ("prelude", toJson prelude), ("imports", toJson imports)]))
