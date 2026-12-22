---
"@stainless-code/codemap": patch
---

Looking up a name in a project without an index no longer waits for a full index. `find-symbol-definitions`, `find-references`, `find-write-sites`, `find-call-sites`, `find-export-sites`, `find-import-sites`, `find-jsx-usages`, `add-jsdoc-deprecated`, and `deprecated-usages` index only the files that contain the name, and return the same rows as before. The result says how much is indexed, for example `Index coverage: partial — 54 of 5559 files indexed`. The first recipe that needs the whole repo builds the full index.

Also fixed: under Node.js, an index update that touched a few hundred large files could stop with `Maximum call stack size exceeded`.
