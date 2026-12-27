---
"@stainless-code/codemap": minor
---

**Codemap no longer changes your `.codemap/config.json`.** Before, every command sorted its keys, formatted it again and deleted keys that it didn't know. Now it only reads the file. `codemap gate --init --write` is the one command that adds to it.

**A key that isn't a setting is now an error in `config.json` too**, as it was in `config.ts` and `config.js`. A misspelled `gates` no longer means "no gates":

```text
Codemap config /app/.codemap/config.json: "gate" is not a setting. Did you mean `gates`? Correct the name or delete it. The settings are gates, root, …
```

- **If you see this after the update,** correct the name in the file that the message names, or delete the key. Codemap never used it. This includes notes of your own. `$schema` is allowed, for your editor.
- A setting that Codemap removed, such as `synthesis`, still only gives a warning. Codemap doesn't delete it from the file any more, so delete it yourself.
- With `--base`, a wrong key in the config of the base commit only gives a warning. A pull request that corrects it passes.
- `defineConfig` only gives types now, and Codemap checks the config when it loads the file. To check an object yourself, use `parseCodemapUserConfig`.
- A `config.json` that isn't valid JSON is named in the error. One with a byte order mark works with Node too.
