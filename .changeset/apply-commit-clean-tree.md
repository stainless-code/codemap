---
"@stainless-code/codemap": patch
---

`apply --commit` and `rename --commit` refuse when a file they would edit has uncommitted changes, and name the files. Before, your own unfinished lines went into the commit. `--dry-run --commit` says so too. With `--until-empty`, a later pass that reaches such a file stops without a commit; what earlier passes wrote stays on disk and is named. When Git refuses the commit, the error lists the edited files and gives Git's reason.
