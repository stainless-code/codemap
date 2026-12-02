---
"@stainless-code/codemap": patch
---

Opt-in token-level clone detection: `clones.enabled` (or `--with-clones`) caches each TS/JS file's normalised token stream, finds repeated runs of at least `minTokens` tokens with a suffix array, and fills the new `clone_groups` / `clone_instances` tables. The new `clones` recipe returns copy-paste spans that whole-function `duplicates` matching misses, including blocks inside larger functions. Off by default — no tokenisation and no rows unless enabled.
