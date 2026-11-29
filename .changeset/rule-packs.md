---
"@stainless-code/codemap": minor
---

Config rule packs: `rules` declares banned imports and banned calls, and the new bundled `rule-violations` recipe surfaces every match with `file_path`, `line`, `rule_name`, `kind`, and the matched value so gates, SARIF, and agents can consume it.

`kind: "banned-import"` matches a module specifier or its resolved path against `source`; `kind: "banned-call"` matches a call's callee name against `callee`. The optional `from` glob scopes either kind to specific files, and `message` is echoed on every matching row. Patterns use SQLite `GLOB`, so an exact string matches exactly and `*` / `?` / `[abc]` add glob semantics. Rows are predicates, not verdicts. Indexes built by an earlier version rebuild automatically on the next index run.
