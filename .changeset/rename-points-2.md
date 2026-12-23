---
"@stainless-code/codemap": patch
---

`rename --define-in` tells the variables of `for (let …)` loops apart, and no longer renames other loops with the one you mean. With `--define-line` alone, both halves of a merged declaration (`const Foo` and `type Foo`) are checked before anything is written. A variable of a block is no longer refused because a file that imports the exported one already has the new name. A file that only `export {}` makes a module counts as a module.
