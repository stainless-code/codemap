---
"@stainless-code/codemap": patch
---

`codemap agents init --git-hooks` installs hooks where Git looks, also in linked worktrees. When `core.hooksPath` is set (Husky), codemap prints what to add instead and exits 1. `--no-git-hooks` cleans both `.git/hooks` and Git's hooks folder.
