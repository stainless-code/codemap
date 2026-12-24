---
"@stainless-code/codemap": patch
---

`audit --base` (and gates with `--base`) now materialise the base commit by letting git write the files itself, instead of piping `git archive` through `tar`. On Windows, files whose names carry non-ASCII letters inside a package folder — for example `packages/app [id] ünïcode` — no longer look removed and introduced, because the file names no longer pass through a tar reader that can misread UTF-8. Files marked `export-ignore` are now part of the base snapshot and `export-subst` keywords are no longer rewritten, so `audit --base HEAD` on a clean work tree reports no differences for such files. Existing audit caches are rebuilt once under the new layout name.
