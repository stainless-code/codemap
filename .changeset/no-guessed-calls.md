---
"@stainless-code/codemap": minor
---

**Guessed calls and two tables with doubled content are gone.** No command and no recipe read them, so all answers stay the same.

| Removed                                                                               | Use now                                                                                  |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Config `synthesis` with `heuristicCalls`, and `calls` with `provenance = 'heuristic'` | nothing: Codemap no longer guesses calls through JSX and event names                     |
| Table `evented_calls`                                                                 | nothing: it only served the guessed calls                                                |
| Table `jsdoc_tags`                                                                    | the text in `symbols.doc_comment`                                                        |
| Table `unresolved_calls` and `meta.unresolved_calls_residual`                         | `SELECT * FROM calls WHERE callee_resolution_kind = 'unresolved' AND is_method_call = 0` |

**Delete `synthesis` from your config.** Codemap removes it from `.codemap/config.json` by itself and says so; with a `config.ts` or `config.js`, every command stops until you delete it. If you use `codemap gate --base`, delete it before you update, because the gate reads the config of the base commit too.

Your own SQL on a removed table fails with a message that names the replacement. `creates` rows (functions that a function builds and returns) stay.
