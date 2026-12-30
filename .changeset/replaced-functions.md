---
"@stainless-code/codemap": patch
---

**A function that the code replaces in an object no longer has a certain caller.** With `const jobs = { run }`, a call `jobs.run()` was a direct caller of `run`, even after `jobs.run = other`. Now `impact` says that the place may call it, as it already did for `{ run() {} }`. The same goes for `{ run: run }` and for an object in the object, and when the write, `register(jobs)` or `vi.spyOn(jobs, "run")` is in another file. Without one of these, the call stays a direct caller.

`trace`, `explore`, `impact` downwards and the recipes agree: they no longer follow such a call. The index is built again once after the update.
