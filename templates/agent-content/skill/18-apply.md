---
topic: apply
when: Use when previewing or applying recipe rows, renames, or affected tests.
---

**Apply workflow (discover → preview → apply):**

1. **Discover** — `query_recipe` / `query --recipe <id> --format diff-json` (or the `added` rows of a saved baseline), or read recipes (`deprecated-symbols`, `find-symbol-references`, `find-jsx-usages`, …) whose frontmatter links apply twins via `actions[].command`. Bundled diff-shape ids: `rename-preview`, `migrate-import-source`, `unused-imports`, `remove-export-keyword`, `migrate-deprecated`, `migrate-jsx-prop`. With `--json`, `actions[].command` comes once per answer, not on each row (where: `codemap skill recipes`). Codemap fills `{{param}}` from `--params` or the default. You fill `{{row.name}}` with that column of the row you act on, and choose tokens such as `NEW` or `REPLACEMENT`.
2. **Preview** — `apply` with `dry_run: true` (or CLI `--dry-run`) — same conflict envelope as writes; zero disk mutation.
3. **Apply** — `apply` with `yes: true` (+ `force: true` when frontmatter has `auto_fixable: false` and allowlist does not cover the id). Re-index (`codemap` / watcher) before a second pass if hunks may have shifted.
4. **Commit (optional)** — CLI `--commit "<msg>"` or MCP `commit_message`, with a recipe only, after a clean apply; with `until_empty`, only when `terminated_by` is `empty`. Refused before writing (naming the files) when a file the run would edit has uncommitted changes — commit or stash those first, or omit `--commit` / leave out `commit_message`.
5. **Agent rows** — when you already have rows (codemod output), skip recipe policy: `apply` with `rows` or CLI `codemap apply --rows -` (needs `--yes` / `yes: true`). For a unified diff, use `git apply`.

**Homonym renames:** `rename-preview` unions every `symbols.name` match unless you pass `define_in=<definition file_path>` (same anchor as `find-symbol-references`). `in_file` (a file or a folder) only narrows output row paths — it does not scope the target symbol. CLI shorthand: `codemap rename <old> <new> [--define-in <file_path>] [--in-file <path>] [--kind <k>]` (alias → `apply rename-preview`). If the result has `skipped_uses`, open those lines and rename them by hand where they mean the same symbol. A rename that would clash with an existing name stops with an error and writes nothing. So does a rename of a class member, unless only the class can use it: `#name`, or `private` in TypeScript without a decorator on it. For those, name the class with `define_in` and `define_line`; `skipped_uses` has places such as `other.name` or `service["name"]` in a test. Preview them with `apply` and `dry_run: true`: `query_recipe` has no rows for a member. `codemap rename` / `apply` stop when that file has several definitions of the name and list them; add `define_line=<line>` (`--define-line`). `skipped_uses` also lists lines in `.vue`, `.svelte`, `.astro` and `.mdx` files, which are never edited: check them by hand.

**Unused `export`:** `apply` with `recipe: "remove-export-keyword"` and `params: {"in_file": "<file or folder>"}` takes the word away from what no other file uses, and never deletes code. `skipped_uses` says for each export why it stays. Needs `force: true`.

**Replacing a deprecated symbol:** `migrate-deprecated` with `symbol` and `replacement`. If the replacement comes from another file or package, pass `replacement_from=<file or package>`: each file then gets that import and loses the old one. A default export can't be the replacement.

**Moving files:** `codemap move <path> <new path>` (tool `move` with `from`, `to`) gives a file or a folder a new place and corrects every import that leads to it and every import in it, in the style that each file uses. Use it instead of `git mv` and repairs by hand. Look first with `--dry-run` / `dry_run: true`, then `--yes` / `yes: true`; `--commit "<msg>"` / `commit_message` commits exactly these files. All paths in `changed` and `left_alone` are those after the move. It never edits paths that aren't imports: `left_alone` lists them with file, line and `reason` (`package.json`, tsconfig, workflows, texts that name the file by its path or by an import name, `__dirname`, imports put together at run time). In a project with Python, its imports are corrected too, but `import a.b` without `as` and texts such as `patch("a.b.c")` are only listed. Change those by hand. It refuses, and writes nothing, when the new place is taken, lies outside the project or is ignored by Git, and when the file isn't in the index.

**Moving a declaration:** `codemap move src/a.ts#parsePrice src/price.ts` (tool `move` with `from: "src/a.ts#parsePrice"`; several: `#one,two`) takes a function, class, type or constant out of a TypeScript or JavaScript file and puts it into another one, new or there already. Its comments and imports come along, imports that nothing needs any more go, and every import and re-export follows. Use it instead of cutting and pasting code. It writes nothing and says why if the code would mean something else at the new place, or if a file would need something that isn't loaded yet. "Move them together: codemap move …" is the finished command for helpers that only this code uses. If a place can't follow, such as `import * as a` with `a.parsePrice`, or if others outside of the project import it, add `--keep-export` / `keep_export: true`: the old file then exports it from the new one. `left_alone` names calls that run at another moment now, new circles between files, mocks and texts.

**diff-json preview:** each hunk includes `ambiguity_count` (occurrences of `before_pattern` on the line that no row claimed); rows sharing one line collapse into a single hunk and apply edits each claimed occurrence right-to-left.

**Affected tests:** **`codemap affected`** (CLI) for CI/shell (`stdin`, `--changed-since`). **`affected`** MCP/HTTP tool for agents. Path sources on CLI: positional → `--stdin` → `--changed-since` → default `HEAD`. On MCP/HTTP: `paths` array → else `changed_since` / `HEAD`. Paths may be project-relative, repository-relative (as `git diff --name-only` prints them, also for deleted files), or absolute inside the project; paths of other packages are ignored. Example:

```bash
codemap affected --json
codemap affected --json --with-summary   # {matches, summary}: is the list complete?
git diff --name-only origin/main | codemap affected --stdin --json
# MCP/HTTP: affected { paths: ["src/foo.ts"] }
```
