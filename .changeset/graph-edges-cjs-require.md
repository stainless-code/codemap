---
"@stainless-code/codemap": patch
---

Extract static CommonJS `require("<string>")` calls as `imports` rows, so `.cjs` / CommonJS files get `dependencies` edges and appear in `affected`, `impact`, `fan-in`, cycle and boundary recipes. Only single-argument string-literal calls are extracted; `require(expr)` and template arguments are skipped because the target is not statically knowable.
