---
"@stainless-code/codemap": minor
---

**The new recipe `unreached-files` lists unused files:** code files that no entry file leads to. Files that only import each other are listed as a group. `unimported-exports` doesn't show such a group, because each of its exports has an importer.

```bash
codemap query --recipe unreached-files
```

- **What counts as a use:** an import, also a lazy one, or a path in a script, workflow, config or string, such as `node scripts/release.mjs` in a `package.json`. Patterns and folders count too: `import.meta.glob`, `require.context`, `node jobs/nightly`, `handler: src/jobs/clean.run` in a config, and `join(__dirname, "setups", name)`. It has to come from a file that is used itself. Chains start at the entry files of frameworks and tools, at tests, at what a `package.json` exports, and at your `entryFiles`.
- **What a row says:** the size of the file, how many other unused files import it (`unreached_importers`), and the comment, document or unused file that still names it (`named_in`).
- **It lists facts, and you decide.** Codemap can't know about a script that people start by hand, or about a folder that a program or a framework reads. When more than half of the rows are in one folder, a message says how to name it in `entryFiles`. To keep a single file out, write `// codemap-ignore-file unreached-files` into it.
- **In a pull request,** a gate with the scope `introduced` reports a new file that nothing uses, and a file that lost its last use.

On cal.com (5,076 code files) the list has 315 rows and takes 0.5 seconds, on n8n without its folder `nodes-base` (27,409 files) 2.1 seconds.

More files count as entry files now, also in `unimported-exports` and `exported-functions-without-callers`: `*.config.*` next to a `package.json`, names that start with a dot, `.storybook/`, `gulpfile.*`, `Gruntfile.*`, `vitest.workspace.*`, `*.bench.*`, `*.check.*` in `__checks__`, `mdx-components` of Next.js and `_meta.*` of Nextra. Their exports have `is_entry_file` = 1 and come last.

The recipes about unused code also say when a sparse checkout lacks code files. Your own SQL can read the two new sources: the view `unlinked_files` (no import leads there) and the table `file_mentions` (who names these files), which is filled for each query and never stored.

The next command builds the index again by itself.
