---
category: Graphs & types
params: []
---

Synthesized callback edges when exploring dispatch paths beyond parse-resolved calls.

Heuristic-only call edges from callback dispatch synthesis (`provenance = 'heuristic'`): JSX parent→child rendering, plus EventEmitter handler dispatch where an `.on` / `.addListener` / `.once` / `.prependListener` registration and a matching `.emit` share a statically known receiver and event name. Requires `synthesis.heuristicCalls: true`. Not type-checked — use for exploratory graphs; default `call-path` excludes these rows. Dynamic event names, member-expression handlers, and `removeAllListeners` / `off` are not synthesized.
