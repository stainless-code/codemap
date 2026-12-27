---
"@stainless-code/codemap": patch
---

**`codemap changes` no longer runs a `config.ts` or `config.js` of the branch it describes.** Before, a pull request that added such a file got its code run, also in the GitHub Action. Now `changes` follows the same rule as `codemap gate --base`:

- Plain values in `config.json`, `config.ts` and `config.js` count as before. Codemap reads them from the text of the file.
- When a value comes from a variable, an import, or a function, the config of the merge base counts for both sides, and the answer says so. **If your config is code,** this is new for you: a setting that you change on a branch shows in `changes` only after the merge, and a config that imports an installed package stops with an error. With plain values, neither happens.
- `gate --base` reads plain values in `module.exports = { … }` too, so it can tell what a change does to them.
- The answer names the settings that a change alters, such as `include` or `boundaries`: `changed_settings` in JSON.
- A `config.ts` with thousands of nested brackets no longer crashes `gate --base`. A config with more than 500 opening brackets or 30,000 characters is treated like one that needs a variable or a function.
- When `config.json`, `config.ts` or `config.js` is a folder or a pipe, every command says so. Before, the message had no file name, or the command waited forever.
- `gate --base` compares the settings the same way from any folder.
- A running `codemap mcp` or `codemap serve` doesn't run a new config for `changes` and for `gate` with `base` either. Other tools still do.
