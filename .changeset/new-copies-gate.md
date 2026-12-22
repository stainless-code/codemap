---
"@stainless-code/codemap": patch
---

Fail a pull request when it adds copied code. The new `new-copies` recipe lists copied blocks with the place of another copy. Used as an `introduced` gate it counts only blocks whose windows occur more often than at the merge base, in changed files, so renames, bug fixes inside a copy, and moved lines pass while a first, third, or longer copy fails as one block row. The PR that turns clone detection on works too: the base is read with clone detection on, so old copies don't count as new. See the gates guide for the copy-paste preset.
