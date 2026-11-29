---
"@stainless-code/codemap": minor
---

Config rule packs: `rules` declares banned imports and banned calls, and the new bundled `rule-violations` recipe surfaces every match with `file_path`, `line`, `rule_name`, `kind`, and the matched value so gates, SARIF, and agents can consume it.

`kind: "banned-import"` matches a module specifier or its resolved path against `source`, including barrel re-exports (`export … from`, `export * from`); `kind: "banned-call"` matches a call's callee name against `callee`. The optional `from` glob scopes either kind to specific files, and `message` is echoed on every matching row. Patterns use SQLite `GLOB`, so an exact string matches exactly and `*` / `?` / `[abc]` add glob semantics. Rows are predicates, not verdicts, and `// codemap-ignore-{next-line,file} rule-violations` suppresses them like any other recipe. Editing `rules` alone is enough to refresh the tables on the next auto-indexing query. An index built before this version gains the rule tables on its next ordinary index pass — no `--full` needed.
