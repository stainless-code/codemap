---
"@stainless-code/codemap": minor
---

**Breaking:** `codemap gate --base <ref>` takes the gates, their limits, the project recipes they use, and all other settings from the merge base instead of the working tree. A pull request can't pass by raising its own limit, removing a gate, or changing the SQL behind it. The answer says what it changes, for example `limit 20 → 50 in this change`, and that the new version counts after the merge. No `config.ts` of the change runs. Without `--base`, the working tree counts as before. MCP, HTTP and the library do the same with `base`.

- A gate shows `23 found, your limit is 20` instead of `23/20`, in text, Markdown, annotations and SARIF. In annotations it is a line of its own before the findings.
- New and changed gates are tried without counting: `It counts after the merge: 3 found, limit 0`, or why the gate can't run.
- `gate --json` has the new key `changes` with `--base`.
- `--base` refuses a config file or state directory outside of the repository, and an index that Git tracks.
- A `config.ts` at the merge base can import files of the repository, the modules built into Node, and `@stainless-code/codemap`, but no installed package.
- The GitHub Action no longer builds the index in a step before the gates.
