---
"@stainless-code/codemap": minor
---

**`impact` no longer takes a function that creates an object for a caller of what the object can do.** With `function toTarget() { return { publish() { send(); } }; }`, everything that used `toTarget()` was listed as reaching `send()`, also code that never publishes.

- `toTarget` is still in the list, with `edge: "created_by"` (downwards `"creates"`), and the walk ends there. To see who uses the object, ask `codemap impact toTarget`.
- `explore` and `node` list the same callers. `trace` still goes through such an object and marks the hop `creates`.
