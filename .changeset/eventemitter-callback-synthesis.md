---
"@stainless-code/codemap": minor
---

Heuristic call synthesis now connects EventEmitter handlers. With `synthesis.heuristicCalls` enabled, `.on` / `.addListener` / `.once` / `.prependListener` registrations are linked to matching `.emit` calls when the receiver and event name are statically known (string literal or `const` visible from the call site's scope), so `calls-including-heuristic` surfaces dispatch edges that static call resolution cannot see.

Receivers match by binding, not by text: same-file joins use a scope-qualified identity, so `this.events` in two classes or a local `emitter` in two functions stay distinct while nested closures over one declaration match. Across files the receiver must be the same imported binding of a module-level export — named, aliased, default-exported, or exported through `export { local as bus }` — and a shadowing parameter or local never matches. Registration handlers must bind, in the registration's lexical scope, to a function-like declaration or import — a constructor parameter binds only inside the constructor body, never in a sibling method; identifier handlers registered at module scope are included, while inline handlers registered at module scope and self-loops are not synthesized; inline handlers inside unnamed callbacks attribute to the enclosing named caller. Scoped re-runs rebuild every heuristic edge of each affected emitting file, so an incremental index keeps the same edges as a full build.

Dynamic event names, member-expression handlers, `removeAllListeners` / `off`, and member-path receivers across files are not synthesized.
