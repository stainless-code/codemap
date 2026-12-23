---
"@stainless-code/codemap": patch
---

Fixes for seven recipes:

- `find-skipped-tests` also finds `skipIf`, `runIf`, `fixme`, `test.describe.skip`, `it.concurrent.skip`, `xit`, `xtest`, `xdescribe`, and, in test files, tests whose title isn't a string. `skipIf` and `runIf` have the new status `conditional` (column `test_suites.is_conditional`).
- `find-swallowed-errors` also finds an empty `catch` (column `try_catch.catch_is_empty`).
- `find-await-in-loop` no longer lists an `await` in a callback or other function inside a loop, or in the list of `for … of await x`.
- `files-largest` lists code files only, without Yarn's `.yarn/` folder.
- `worst-covered-exports` leaves out tests and files that the coverage report doesn't contain. Without coverage it now lists nothing.
- `large-functions` has the parameters `min_lines` and `path_prefix`.
- `visibility-tags` has the parameters `visibility` and `path_prefix`.

An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
