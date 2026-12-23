---
"@stainless-code/codemap": patch
---

The `actions` of a recipe now come once per answer instead of in every row. On five recipes in a large repository this made `query --recipe … --json` 42 to 68 % smaller.

Before:

```json
[
  {
    "name": "a",
    "file_path": "src/a.ts",
    "actions": [{ "type": "flag-caller" }]
  },
  {
    "name": "b",
    "file_path": "src/b.ts",
    "actions": [{ "type": "flag-caller" }]
  }
]
```

Now, on stdout, still a plain array:

```json
[
  { "name": "a", "file_path": "src/a.ts" },
  { "name": "b", "file_path": "src/b.ts" }
]
```

and once next to it:

```
@codemap/actions [{"type":"flag-caller"}]
```

- **Command line** (`query --recipe`, `affected`): that line is on stderr. A script that joins both streams (`2>&1 | jq`) must keep them apart.
- **MCP**: a content block after the rows, `@codemap/actions`.
- **HTTP**: the header `X-Codemap-Actions`, percent-encoded JSON. Above 8 KiB it leaves out the descriptions.
- **Answers that are an object** (`--group-by`, `--baseline`, `affected --json --with-summary`, each gate of `gate --json`): the key `actions` next to the rows.

An answer without rows has no actions. A row with its own `actions` column keeps it.

A command that needs a value from a row names the column: `codemap apply migrate-deprecated --params symbol={{row.name}},replacement=REPLACEMENT --dry-run`. Before, it said `symbol=SYMBOL`.

`trace`, `explore` and `node` no longer carry actions; these only pointed to snippets that the answer already has. The messages of `gate` in SARIF and annotations, and of `query_recipe` over MCP and HTTP in SARIF, annotations and Code Climate, no longer contain the text of the actions. Over MCP and HTTP this changes the Code Climate fingerprints once. Signal ids and evidence hashes stay the same.
