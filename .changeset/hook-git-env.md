---
"@stainless-code/codemap": patch
---

Commands run from a Git hook now give the same answers as outside it. Before, Git variables a hook sets — its repository folder without a work tree, or the temporary index of a partial commit — could make codemap treat a project folder as the whole work tree, read a half-staged index, or stop with "not a git repository" for a relative folder. An explicit `GIT_DIR` together with `GIT_WORK_TREE` still works as set.
