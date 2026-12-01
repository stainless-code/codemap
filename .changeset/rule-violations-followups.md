---
"@stainless-code/codemap": patch
---

`rule-violations` report a wrapped `export { … } from "banned"` once, anchored on the `export` line, instead of once per exported name — and a `codemap-ignore-next-line` above `export {` now suppresses the whole statement. Re-export rows carry the new `exports.statement_line_start` column, so an index built before it is rebuilt with `codemap --full`.

CSS `@import` rows record their real line instead of `0`, so SARIF and codeclimate can place a banned stylesheet import. `ParsedFile.cssImports` carries those rows (source + 1-based line) while `cssImportSources` keeps its `string[]` shape; CSS class, keyframe and custom-property rows are 1-based too instead of one line early or `0`. Both rule tables (`banned_import_rules` / `banned_call_rules`) now have a raw-SQL golden pinning kind separation, the defaulted `from_glob` of `*`, and `NULL` messages.
