---
anchor: global
category: CI / dead code / boundaries
actions:
  - type: review-boundary-violation
    description: "Either move the import to satisfy the rule, broaden the rule, or document the exception. Codemap never auto-fixes."
---

Imports matching declared deny rules when checking architectural boundaries.

Surfaces resolved edges from `dependencies` that match a `deny` rule declared under `boundaries:` in `.codemap/config.ts`. Each row is one violation: a `from_path` file (matching `rule_from_glob`) depends on a `to_path` file (matching `rule_to_glob`). Static imports, barrel re-exports, and resolved dynamic `import()` all create edges — each row carries `dependency_kind` (`static` | `dynamic`), so a gate or ad-hoc query can keep only static imports (e.g. a SQL gate with `WHERE d.kind = 'static'`).

Rows include **`reason`** (`boundary_deny_match`) and **`evidence_json`** (JSON array with the matched rule tuple) so agents can cite why the edge fired without re-querying `boundary_rules`.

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
      action: "deny",
    },
  ],
});
```

The shape lives in Codemap's Zod config schema (the `boundaries` array on the user-config object); fields validate at config-load time. `action` defaults to `"deny"` — `"allow"` is reserved for future whitelist semantics and is currently a no-op.

## Use

```bash
codemap query --recipe boundary-violations --json
codemap query --recipe boundary-violations --format sarif > findings.sarif
codemap query --recipe boundary-violations --format annotations
codemap query --recipe boundary-violations --format codeclimate > gl-code-quality-report.json
codemap query --recipe boundary-violations --format badge
```

SARIF / annotations / codeclimate / badge consume the `file_path` location column (the `from_path` of the violating import) and emit one finding per row. Code Climate uses `location.lines.begin: 1` when the recipe has no `line_start` column. SARIF rule id is `codemap.boundary-violations` (the per-rule `name` is in the row body via the `rule_name` field).

## What v1 covers

- Resolved import edges in the `dependencies` table.
- SQLite `GLOB` matching — `*`, `?`, `[abc]`. **Important:** SQLite's `*` is not filesystem-aware — it matches any sequence of characters **including `/`**, so `src/ui/*` matches everything under `src/ui/` at any depth (`src/ui/Button.tsx`, `src/ui/forms/Input.tsx`, `src/ui/forms/internal/util.ts`, …). There is no single-segment wildcard: `[^/]` consumes one character and a following `*` crosses `/` again, so `src/ui/[^/]*.tsx` still matches `src/ui/forms/Input.tsx`. There is no `**` glob in SQLite either; a rule that must stay at one directory level needs one entry per directory, and ad-hoc queries filter twice — `GLOB 'src/ui/*' AND NOT GLOB 'src/ui/*/*'`.

## What v1 does not cover

- Bare specifiers that don't resolve to a project file (`import x from "lodash"`) — those don't appear in `dependencies` at all.
- Type-only imports (`import type { X }`) appear in `imports.is_type_only` but not in `dependencies` (no resolved edge); deliberate to avoid noise on type-only crossings.
- Layer ordering, element-type rules, "allow within own glob" sugar — current shape is two-glob deny lists. Promote to richer shapes only when a real recipe demands it.
