---
"@stainless-code/codemap": patch
---

**`codemap … | head` no longer ends with an error.** When the next command in a pipe stopped reading early, long outputs such as `codemap skill --full` ended in a stack trace with `EPIPE`. Now codemap ends quietly, with the exit code that the answer deserves.
