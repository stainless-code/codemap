---
anchor: global
category: Usage & boundaries
identity:
  - file_path
  - kind
  - rule_name
  - matched_value
  - matched_via
params:
  - name: kind
    type: string
    required: false
    default: ""
    description: 'Only one kind of rule: boundary, banned-import or banned-call (default "", all of them)'
actions:
  - type: review-rule-violation
    description: "This import or call matches a rule of your config: `rule_name` says which rule, `matched_value` what matched."
---

Imports and calls that break a boundary or a rule of your config.

Each row is one place in the code that breaks one rule. `kind` says what sort of rule it is:

| `kind`          | Comes from    | Finds                                                               | `matched_value`                          |
| --------------- | ------------- | ------------------------------------------------------------------- | ---------------------------------------- |
| `boundary`      | `boundaries:` | An import from a file in `from_glob` of a project file in `to_glob` | The imported file                        |
| `banned-import` | `rules:`      | An import whose specifier or resolved path matches `source`         | The specifier, or else the resolved path |
| `banned-call`   | `rules:`      | A call whose name (`calls.callee_name`) matches `callee`            | The name of the call                     |

Rows are predicates, not verdicts: `kind` and `rule_name` tell a gate or agent which rule matched.

Every row has **`line`** (also as **`line_start`** for the SARIF, annotation and Code Climate formats), **`message`** (for a boundary "`from_glob` must not import `to_glob`"; for the others the `message` of the rule, or `NULL`), **`reason`** (`boundary_deny_match` | `banned_import_match` | `banned_call_match`), and **`evidence_json`** (the rule that matched), so agents can cite why the row is there without reading the rule tables.

`boundary` and `banned-import` read every import, and **`matched_via`** says which form it has:

- `import`: an import statement or a `require()`.
- `re-export`: `export { x } from "mod"` or `export * from "mod"`. One row per statement, at the line of the `export` keyword.
- `lazy`: `import("mod")` with a plain string.
- `type`: `import("mod").Name` inside a type.

Type-only imports count too. `banned-call` reads calls that are written in the code.

`// codemap-ignore-next-line rule-violations` and `// codemap-ignore-file rule-violations` remove a match of every kind. For a re-export the comment goes above the `export` keyword and covers all names in the braces. For an `import()` over several lines, `line` is the line of the string, so the comment goes right above the string.

## Configure

`.codemap/config.ts`:

```ts
import { defineConfig } from "@stainless-code/codemap";

export default defineConfig({
  boundaries: [
    {
      name: "ui-cant-touch-server",
      from_glob: "src/ui/**",
      to_glob: "src/server/**",
    },
  ],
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

Use a boundary to keep folders of the project apart. It looks at the file that an import leads to, so an alias or a relative path makes no difference. Use `banned-import` for packages: `lodash` is no file of the project, so a boundary never sees it.

The `action` of a boundary is `"deny"` when you leave it out. `"allow"` has no effect yet. `from` of a rule defaults to `*` (every indexed file).

All globs are SQLite `GLOB` patterns: an exact string matches exactly, and `*` / `?` / `[abc]` add glob semantics. SQLite's `*` matches any sequence of characters **including `/`**, so `src/ui/*` matches at any depth. SQLite has no single-segment wildcard: `[^/]` consumes one character and a following `*` crosses `/` again, so `src/ui/[^/]*` still matches `src/ui/forms/Input.tsx`. To confine a query to direct children of one directory, filter twice in ad-hoc SQL:

```sql
SELECT file_path, source FROM imports
WHERE file_path GLOB 'src/ui/*'
  AND file_path NOT GLOB 'src/ui/*/*';
```

The glob of a rule can't stop at one directory level, because every `*` crosses `/`. For a single-level rule, keep the glob wide and filter `file_path` in the gate or in ad-hoc SQL as above.

Rules are reconciled on the next index pass. Editing `boundaries` or `rules` alone is enough to trigger one: the auto-index freshness check hashes them, so an auto-indexing query refreshes the tables before it reads.

If no rule of the kind you ask for is configured, the answer is empty and a message says so. The same when a pattern of a rule matches no indexed file, because such a rule never finds anything. A gate on this recipe fails when no rule can find anything, because an empty list proves nothing.

## Use

```bash
codemap query --recipe rule-violations --json
codemap query --recipe rule-violations --params kind=banned-import --json
codemap boundaries --json   # the same as --params kind=boundary
codemap query --recipe rule-violations --format sarif > findings.sarif
codemap query --recipe rule-violations --format annotations
codemap query --recipe rule-violations --format codeclimate > gl-code-quality-report.json
```

SARIF, annotations and Code Climate have one finding per row, at its line. The SARIF rule id is `codemap.rule-violations`; the name of your rule is in the text of the finding.

Gate example (`.codemap/config.ts`):

```ts
export default defineConfig({
  boundaries: [
    { name: "ui-no-server", from_glob: "src/ui/**", to_glob: "src/server/**" },
  ],
  gates: [
    {
      name: "architecture",
      recipe: "rule-violations",
      params: { kind: "boundary" },
      max: 0,
      level: "error",
    },
  ],
});
```

## What it does not cover

- Boundaries for an import that can't be resolved. In a monorepo whose dependencies aren't installed, that can be every import from one package to another. A `banned-import` on the specifier still works.
- `import()` with a computed path or a template string. Codemap can't tell which file it loads.
- Re-export chains: a rule matches the module written in the file itself, so a banned `lodash` or a forbidden folder reached through `export * from "./inner"` is not a row. Ban the module in between or follow `re_export_chains`.
- Rules for one imported name (e.g. "don't import this one named export"): use `unimported-exports` or ad-hoc SQL over `import_specifiers`.
- Auto-fix. Rows are findings; the call is yours.
