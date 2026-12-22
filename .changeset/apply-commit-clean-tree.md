---
"@stainless-code/codemap": patch
---

`apply --commit` (and `rename --commit`) now checks, against the exact files the apply engine resolved to write, whether any of them has uncommitted changes — and refuses before writing, naming those files instead of silently committing your own lines in them. With `--until-empty`, files this run already wrote do not count as yours; a later pass that reaches a dirty file stops without committing, with earlier passes' edits already on disk and named. When `git add` or the commit itself fails, the error lists the edited files on disk (plus git's own message, exit code, or spawn error when git said nothing) instead of suggesting undo commands.
