# codemap_agents

What coding agents get: `codemap agents install`, `status` and `uninstall`, the removal of what the old `agents init` wrote, and the texts of `codemap skill` and `codemap rule`. Port of `agents-*.ts`, `jsonc.ts`, `agent-content.ts` and the part of `codemap-invocation.ts` that writes an MCP entry.

The texts in `templates/` are compiled in, so nothing has to be found on the disk. A test compares the list of sections with the folder.

## Generated sections

`recipe-catalog` and `schema` come from the program. Whoever prints the skill passes a function for them, with `recipes_section` and `schema_section` for the text. Without an answer, the text of the template says where to look.

## Differences

- **Messages of the system.** A file that can't be written gives `EACCES: permission denied, <path>`, without the call of Node (`open '<path>'`).
- **Wrong options** have words of their own: `unknown option "--force".`, `unexpected argument "extra".`, `--agent needs a value.` The TypeScript version shows those of Node or Bun, which differ from each other.
- **A value in an MCP file that isn't JSON,** such as `{"a": 01}`, is named with its place: `invalid JSON at offset 6: expected a value`. The TypeScript version shows the message of the runtime without a place.
- **An MCP file with more than 200 nested brackets** is left alone and named.
- **A receipt that names something without its hash** gives the note that this version doesn't know it. The TypeScript version takes the file for changed.
