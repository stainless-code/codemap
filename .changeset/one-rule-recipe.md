---
"@stainless-code/codemap": patch
---

`rule-violations` now reports all rules of the config: `boundaries`, banned imports and banned calls. The `boundaries` option of the config stays as it is.

- A boundary now has a row for every import that breaks it, with `line` and `message`. SARIF, annotations and Code Climate point to that line instead of line 1.
- Banned imports are also found in `import("…")`. The new column `matched_via` says `import`, `re-export` or `lazy`.
- `// codemap-ignore-next-line rule-violations` and `// codemap-ignore-file rule-violations` work for boundaries too.
- The parameter `kind` asks for one kind of rule: `boundary`, `banned-import` or `banned-call`.
- When no rule of that kind is configured, a message says so, and a gate or `--ci` fails.

`boundary-violations` is gone. Use `codemap boundaries` or `codemap query --recipe rule-violations --params kind=boundary`. The imported file is in `matched_value` (before: `to_path`), and `matched_via` replaces `dependency_kind`. The globs of the rule are in `message` and `evidence_json`. A gate on `rule-violations` that you already have now reports boundaries as well; give it the parameter `kind` to keep it to one kind of rule, one gate for each kind.
