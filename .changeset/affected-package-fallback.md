---
"@stainless-code/codemap": patch
---

`codemap affected` now finds tests that import one of the project's own packages by name when that name leads to a build (`dist/…`), a custom `exports` condition or a package that isn't installed. It counts such an import as a dependency on the whole package and marks the tests it adds with `package_fallback`, which names the import (in text output: `whole package: …`). These runs report `terminated_by: "exhausted"` instead of `"unresolved"`, so CI scripts that ran every test on `"unresolved"` now run the list. Not covered: relative imports of build output (`../dist/index.js`). A `package.json` that can't be read now gives a warning and `"unresolved"`. `affected` and `rename` also find own packages when a custom `include` leaves out `package.json`. Without an index, `affected` no longer misses a `require` that `exports` sends to another file than `import`, and a relative import of a folder whose `package.json` names the entry.
