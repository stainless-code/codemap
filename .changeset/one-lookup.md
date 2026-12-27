---
"@stainless-code/codemap": minor
---

**One command for each lookup.** `snippet`, `node`, `symbols` and the tool `apply_rows` are gone. The old names give an error that says what to use. In an MCP client, the tools and the resource are no longer in the list.

| Removed                                              | Use instead                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `codemap snippet <name>`                             | `codemap show <name> --source`, with the same rows and the same note `[STALE]`             |
| Tool `snippet`                                       | Tool `show` with `source: true`                                                            |
| `codemap node <name>`, tool `node`                   | `codemap explore <name>`, tool `explore`. `center` is now in `snippets`                    |
| `codemap symbols <name>`, `codemap://symbols/{name}` | `codemap show <name> --json`, tool `show`. An unknown name is an error on the command line |
| Tool `apply_rows`                                    | Tool `apply` with `rows`, with the same checks                                             |

- `explore` takes `--in <path>` (`in`), shows the source of the asked names first, and says when a name has no definition.
- `explore --kind` filters the neighbours. To see one kind of definition, use `show --kind`.
- `explore` cuts a very long definition to leave room for its neighbours. For `App` in Excalidraw, the source was one character.
- **`codemap apply --rows` refuses `--commit`, `--force` and `--max-passes`**, as MCP and HTTP do. Until now it ignored the last two. Commit rows with `git commit` after the run.
- The JavaScript API is unchanged.
