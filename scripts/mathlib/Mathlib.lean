-- What `import Mathlib` loads in the browser. All of Mathlib overruns wasm32's 4 GB while
-- importing; this part peaks at about 3.5 GB with `exact?` running. Built in place of
-- Mathlib's own root (MATHLIB_ROOT, see graph.mjs); every other module stays importable directly.
import Mathlib.Tactic
import Mathlib.Analysis.SpecialFunctions.Trigonometric.Deriv
