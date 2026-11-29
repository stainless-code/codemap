---
"@stainless-code/codemap": minor
---

Heuristic call synthesis now connects EventEmitter handlers. With `synthesis.heuristicCalls` enabled, `.on` / `.addListener` / `.once` / `.prependListener` registrations are linked to matching `.emit` calls when the receiver and event name are statically known (string literal or same-file `const`), so `calls-including-heuristic` surfaces dispatch edges that static call resolution cannot see. Same-file receivers match directly; across files the emitter must be the same imported binding. Dynamic event names, member-expression handlers, and `removeAllListeners` / `off` are not synthesized.
