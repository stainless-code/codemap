---
"@stainless-code/codemap": patch
---

A file that cannot be read (for example `chmod 000`) no longer disappears silently: it stays out of the index, the run warns about it (naming the first five), and it indexes normally on a later run once it can be read again. A file that vanished during the run is not an error.
