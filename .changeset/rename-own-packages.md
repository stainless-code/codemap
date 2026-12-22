---
"@stainless-code/codemap": patch
---

`codemap rename` now lists named imports and re-exports of your own workspace packages that it can't resolve, for example with a custom condition in `exports` or before the packages are installed. They were left alone without a word when `exports` names a source file. Packages that can't export the name are no longer listed. A string that names a member of an imported module, such as `vi.spyOn(lib, "fn")`, is listed too.
