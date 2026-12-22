---
"@stainless-code/codemap": patch
---

`codemap agents init --git-hooks` installs hooks where Git looks, including the shared folder in linked worktrees, and makes non-executable hooks executable. Below the top of the worktree both hook commands are refused; with `core.hooksPath` (Husky) codemap prints what to add instead and exits 1. `--no-git-hooks` cleans `.git/hooks` and Git's hooks folder (the shared folder too in linked worktrees), leaves a `core.hooksPath` folder outside the project alone, and names Husky files still to clean by hand. Hooks codemap creates start with `#!/bin/sh`, so Git on Windows runs them.
