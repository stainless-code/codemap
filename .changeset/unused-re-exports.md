---
"@stainless-code/codemap": minor
---

**`unimported-exports` knows what entry files re-export, and lists unused re-exports.**

- What an entry file exports counts as used, through any number of re-exports, `export *` included. `exported_by` says `entry file`, and `include_known_uses=false` leaves the row out. So `"entryFiles": ["db/index.ts"]` is enough for a schema that a tool reads through that file.
- A re-export that no import goes through has a row of its own, with `kind` = `re-export` and the module in `re_export_source`. `export * from` has the name `*`.
- `count_test_imports=false` leaves out what test files and test folders export.

`re_export_source` is now part of what makes a row the same in a baseline or gate. On cal.com the list without known uses grows from 990 to 1,465 rows by the re-exports. With `count_test_imports=false` it loses 122 exports of test files.
