---
"@stainless-code/codemap": minor
---

`codemap changes` names what a change left without a use, and better tests:

```md
- Lost the last use: `helpIcon` `packages/excalidraw/components/icons.tsx:1935` (package export)
- Lost the last use outside of tests: file `packages/excalidraw/components/Popover.tsx` (package export)
```

- `lost_last_use` lists exports and files that something used at the base commit and nothing uses now, also when the change doesn't touch their file. Each entry says who used it, which tests still do, whether a package exports it or a framework loads it, and where Codemap can't tell.
- A test file that the change edits is named before a nearer one when it reaches the declaration through imports. `nearest_test` has `in_change` for that, and `used_in.test_files` starts with the edited tests, no longer with the others.
- The Markdown is shorter: "used in 3 files, 1 unchanged" instead of "used in 3 files, 1 outside this change", and "nearest 2 imports away" instead of "nearest test 2 imports away".
- MCP, HTTP and the comment on a pull request have the same.
