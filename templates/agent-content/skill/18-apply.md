---
topic: apply
when: Use when previewing or applying recipe rows, renames, or affected tests.
---

**Apply workflow (discover → preview → apply):**

1. **Discover** — `query_recipe` / `query --recipe <id> --format diff-json` (or audit `added` rows from a baseline diff), or read recipes (`deprecated-symbols`, `find-symbol-references`, `find-jsx-usages`, …) whose frontmatter links apply twins via `actions[].command`. Bundled diff-shape ids: `rename-preview`, `migrate-import-source`, `replace-marker-kind`, `stale-imports`, `migrate-deprecated`, `deprecated-usages`, `migrate-jsx-prop`, `add-jsdoc-deprecated`. On `--json`, each row includes rendered `actions[].command` when the recipe declares them (`{{param}}` filled from bound `--params` / defaults; sentinel tokens like `SYMBOL`, `NEW`, `OLD_SOURCE` are **not** CLI param names — replace them from each row before apply; use lowercase `old_source=` in `--params`, not the `OLD_SOURCE` sentinel).
2. **Preview** — `apply` with `dry_run: true` (or CLI `--dry-run`) — same conflict envelope as writes; zero disk mutation.
3. **Apply** — `apply` with `yes: true` (+ `force: true` when frontmatter has `auto_fixable: false` and allowlist does not cover the id). Re-index (`codemap` / watcher) before a second pass if hunks may have shifted.
4. **Commit (optional)** — CLI `--commit "<msg>"` or MCP `commit_message` on recipe `apply` / `apply_diff_input` after a clean apply; with `until_empty`, only when `terminated_by` is `empty`. Refused before writing (naming the files) when a file the run would edit has uncommitted changes — commit or stash those first, or omit `--commit` / leave out `commit_message`.
5. **Agent rows / diffs** — when you already have hunks (codemod output), skip recipe policy: `apply_rows` / `apply_diff_input` or CLI `codemap apply --rows -` / `--diff-input` (both need `--yes` / `yes: true`).

**Homonym renames:** `rename-preview` unions every `symbols.name` match unless you pass `define_in=<definition file_path>` (same anchor as `find-symbol-references`). `in_file` only narrows output row paths — it does not scope the target symbol. CLI shorthand: `codemap rename <old> <new> [--define-in <file_path>] [--in-file <prefix>] [--kind <k>]` (alias → `apply rename-preview`). If the result has `skipped_uses`, open those lines and rename them by hand where they mean the same symbol. A rename that would clash with an existing name, and a rename of a class member, stops with an error and writes nothing. `codemap rename` / `apply` stop when that file has several definitions of the name and list them; add `define_line=<line>` (`--define-line`). `skipped_uses` also lists lines in `.vue`, `.svelte` and `.mdx` files, which are never edited: check them by hand.

**diff-json preview:** each hunk includes `ambiguity_count` (occurrences of `before_pattern` on the line that no row claimed); rows sharing one line collapse into a single hunk and apply edits each claimed occurrence right-to-left.

**Affected tests:** **`codemap affected`** (CLI) for CI/shell (`stdin`, `--changed-since`). **`affected`** MCP/HTTP tool or **`query_recipe`** with `recipe: "affected-tests"` for agents. Path sources on CLI: positional → `--stdin` → `--changed-since` → default `HEAD`. On MCP/HTTP: `paths` array → else `changed_since` / `HEAD`. Example:

```bash
codemap affected --json
codemap affected --json --with-summary   # {matches, summary}: is the list complete?
git diff --name-only origin/main | codemap affected --stdin --json
# MCP/HTTP: affected { paths: ["src/foo.ts"] }  — or query_recipe fallback:
codemap query --json --recipe affected-tests --params changed_files=src/foo.ts
```
