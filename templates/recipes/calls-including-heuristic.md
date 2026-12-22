---
anchor: global
category: Graphs & types
params: []
---

Synthesized callback edges when exploring dispatch paths beyond parse-resolved calls.

Heuristic-only call edges from callback dispatch synthesis (`provenance = 'heuristic'`): JSX parent→child rendering, plus EventEmitter handler dispatch where an `.on` / `.addListener` / `.once` / `.prependListener` registration and a matching `.emit` share a statically known event name and the same receiver binding (same-file receivers resolve through their declaring scope; across files both must import the same exported binding). Requires `synthesis.heuristicCalls: true`. Not type-checked — use for exploratory graphs; default `call-path` excludes these rows. Dynamic event names, member-expression handlers, inline handlers registered at module scope or inside unnamed functions there, and `removeAllListeners` / `off` are not synthesized.
