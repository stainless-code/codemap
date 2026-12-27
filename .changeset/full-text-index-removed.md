---
"@stainless-code/codemap": minor
---

**The full-text index is gone. `codemap search <text>` replaces it.** It reads the files as they are now, needs no setting and no index, and says which function each line is in. The old search listed every symbol of a file that contained the text.

| Removed                                                  | Use instead                                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `codemap show --query 'text' --with-fts`, also `snippet` | `codemap search 'text'`                                                                                 |
| `with_fts` of the tools `show` and `snippet`             | the tool `search` with `{ "texts": ["text"] }`                                                          |
| `codemap --with-fts`, `"fts5": true` in the config       | nothing. Delete the setting; until then Codemap warns that it has no effect                             |
| `source_fts` in your own SQL, recipes and gates          | the table `hits`: `codemap query --text 'text' "SELECT * FROM hits"`. It has each line, not whole files |

- `show --query` looks for names only. Its answer no longer has the field `warning`.
- **The old texts are deleted.** With `fts5` on, the index had a copy of every file, with any password in it. Turning the setting off left parts of it in `index.db`. The first command that updates the index now removes the old index completely, and the snapshots of older versions in `.codemap/audit-cache/`. Your saved baselines, loaded coverage and the run counts of recipes stay.
- **Restart your editors and Codemap servers after the update, and delete `fts5` from the config.** An older server that still runs writes the texts into the index again with its next call.
- If an older Codemap server is reading the index at that moment, the command stops and asks you to stop the server first.
- Codemap can't clean copies that you made of the index, such as a cache in CI or a backup.
- The index still has short parts of your code: signatures, doc comments, values of constants, notes such as `TODO`, and what a `throw` throws. With `--with-clones`, it no longer has all strings of the code, only short hashes of them.
