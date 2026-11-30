---
anchor: global
category: CI / dead code / boundaries
actions:
  - type: review-rule-violation
    description: "Either change the import or call to satisfy the rule, narrow or remove the rule in config, or document the exception. Codemap never auto-fixes."
---

Imports and calls matching a config-declared rule pack.

Surfaces rows for the `rules:` entries declared in `.codemap/config.ts`. Each row is one match: a `banned-import` (`kind`) whose module specifier or resolved path matches the rule's `source`, or a `banned-call` whose `callee_name` matches the rule's `callee`. A rule's optional `from` glob scopes the match to specific files. Rows are predicates, not verdicts — `kind` and `rule_name` tell a gate or agent which rule matched.

Rows include **`line`** (also aliased as **`line_start`** for the SARIF / annotation formatters), **`matched_value`** (the specifier, resolved path, or callee that matched), **`message`** (the rule's configured message, or `NULL`), **`reason`** (`banned_import_match` | `banned_call_match`), and **`evidence_json`** (the matched rule tuple) so agents can cite why the row fired without re-querying the rule tables. `banned-import` evidence carries `matched_via` — `import` for an import statement, `re-export` for a barrel.

`banned-import` reads every import statement in `imports`, so bare specifiers (`import x from "lodash"`) are matched even when they never resolve to a project file. It also reads barrel re-exports — `export { default } from "lodash"` and `export * from "lodash"` live in `exports.re_export_source`, not `imports`, and are matched from there. Re-export rows are per statement, not per exported name: a wrapped multi-line `export { … } from "banned"` yields one row, anchored on the `export` keyword's line. `banned-call` reads AST call edges in `calls` only — callback-synthesis edges (`provenance = 'heuristic'`) are excluded.

Both `// codemap-ignore-next-line rule-violations` and `codemap-ignore-file rule-violations` directives are honored; a suppressed match never becomes a row. For a re-export the directive applies to the statement line, so one above `export {` covers every name inside the braces.

## Configure

`.codemap/config.ts`:

```ts
import { defineConfig } from "@stainless-code/codemap";

export default defineConfig({
  rules: [
    {
      kind: "banned-import",
      name: "ui-no-lodash",
      from: "src/ui/**",
      source: "lodash*",
      message: "Use the project's native helpers.",
    },
    {
      kind: "banned-call",
      name: "no-console-debug",
      from: "src/**",
      callee: "console.debug",
    },
  ],
});
```

`from` defaults to `*` (every indexed file). `source` and `callee` are SQLite `GLOB` patterns — an exact string matches exactly, `*` / `?` / `[abc]` add glob semantics. SQLite's `*` matches any sequence of characters **including `/`**, so `src/ui/*` matches at any depth. SQLite has no single-segment wildcard: `[^/]` consumes one character and a following `*` crosses `/` again, so `src/ui/[^/]*` still matches `src/ui/forms/Input.tsx`. To confine a query to direct children of one directory, filter twice in ad-hoc SQL:

```sql
SELECT file_path, source FROM imports
WHERE file_path GLOB 'src/ui/*'
  AND file_path NOT GLOB 'src/ui/*/*';
```

A rule's `from` is one glob and can't stop at one directory level, because every `*` crosses `/`. For a single-level rule, keep `from` wide and filter `file_path` in the gate or in ad-hoc SQL as above.

Rules are reconciled on the next index pass. Editing `rules` alone is enough to trigger one: the auto-index freshness check hashes the resolved rule set, so an auto-indexing query refreshes the tables before it reads.

## Use

```bash
codemap query --recipe rule-violations --json
codemap query --recipe rule-violations --format sarif > findings.sarif
codemap query --recipe rule-violations --format annotations
codemap query --recipe rule-violations --format codeclimate > gl-code-quality-report.json
```

SARIF / annotations / codeclimate consume `file_path` + `line_start` and emit one finding per row. SARIF rule id is `codemap.rule-violations`; the per-rule `name` is in the row body via `rule_name`.

Gate example (`.codemap/config.ts`):

```ts
export default defineConfig({
  rules: [{ kind: "banned-call", name: "no-eval", callee: "eval" }],
  gates: [
    { name: "no-eval", recipe: "rule-violations", max: 0, level: "error" },
  ],
});
```

## What it does not cover

- Dynamic `import()` inside expressions — those land in `dynamic_imports`, not `imports`.
- Re-export chains: a rule matches the specifier written in the re-exporting file, so banned `lodash` reached through `export * from "./inner"` (where `inner` itself re-exports `lodash`) is not a row. Ban the intermediate module or follow `re_export_chains`.
- Specifier-level rules (e.g. "don't import this one named export") — use `unimported-exports` or ad-hoc SQL over `import_specifiers`.
- Auto-fix. Rows are findings; the call is yours.
