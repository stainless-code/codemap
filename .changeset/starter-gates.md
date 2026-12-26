---
"@stainless-code/codemap": minor
---

**`codemap gate --init` gives you gates to start with.** It shows the gates and what each one asks. With `--write` it adds them to `.codemap/config.json`, where you change or delete any line. Nothing is on by default.

```bash
codemap gate --init
codemap gate --init --write
codemap gate --base origin/main
```

- **New import cycles** (`circular-imports`, `error`): Which files are in an import cycle now and weren't before?
- **New complex functions** (`functions-by-cognitive-complexity`, `warning`): Which functions have a cognitive complexity of 25 or more now and hadn't before?

- Your gates and settings stay as they are, and a gate that you have already is skipped. A `config.ts` or `config.js` is never edited: you see what to add.
- `--json` gives the same as data, so that an agent can show it to you before it writes. `codemap skill gates` tells it when to offer this.
- On 80 merged changes of cal.com, excalidraw and nest, 2 of 8 rows weren't worth a look. [The guide](https://github.com/stainless-code/codemap/blob/main/apps/docs/content/guides/gates.mdx#start-with-two-gates) says how long the gates take and when to leave one out.
