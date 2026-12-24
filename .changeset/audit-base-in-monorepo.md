---
"@stainless-code/codemap": patch
---

`audit --base` (and gates with `--base`) now work when the project is a folder inside its git repository, such as a package of a monorepo, and resolve imports at the base commit the same way as at head: a tsconfig that extends a file above the project, or an import of a workspace or installed package, no longer looks newly introduced. Paths in the report stay relative to the project folder, a base commit from before the folder existed counts as an empty project, and files whose names carry non-ASCII letters inside a package folder no longer look removed and introduced. Files marked `export-ignore` are part of the base snapshot and `export-subst` keywords are no longer rewritten, so `audit --base HEAD` on a clean work tree reports no differences for such files. Existing audit caches are rebuilt once.
