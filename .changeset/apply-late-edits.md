---
"@stainless-code/codemap": patch
---

**`codemap apply` and `codemap rename` no longer overwrite an edit that somebody saves while they run.** Before, they wrote what they had read at the start. Now they read all files again before the first write. If one has changed, that is a conflict, and nothing is written.

Each file is also checked right before it is replaced. If it changed after the first write, only this file stays as it is: the answer lists it under `conflicts`, the written ones under `files`, and the exit code is 1. The terminal names the written files, and the one left alone with the reason.

Nothing is locked. An edit that is saved in the moment between the last check and the replacement is still lost.
