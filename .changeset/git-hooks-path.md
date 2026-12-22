---
"@stainless-code/codemap": patch
---

`codemap agents init --git-hooks` now asks Git where hooks belong. It works in linked worktrees: hooks go to the repository's shared folder and run for all worktrees, and the hook indexes the worktree where the commit happened. When `core.hooksPath` is set (Husky, lefthook, global config), codemap writes no hook, prints the hooks folder and the exact block to add to your own hooks, and exits 1 while still doing the rest of the run. `--no-git-hooks` removes codemap blocks from `.git/hooks` and from the folder Git uses when it is inside the project, leaves a hooks folder outside the project alone, and keeps your own hooks byte-identical with their mode.
