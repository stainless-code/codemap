---
anchor: global
category: Coverage & churn risk
actions:
  - type: review-for-deletion
    auto_fixable: false
    description: "Exported function with zero callers and zero (or unmeasured) coverage — check `confidence` before deleting. `high` = ingested 0% coverage; `medium` = static dead only (run `codemap ingest-coverage` to confirm). Verify framework entry points (Next.js page.tsx, Storybook, vite.config.ts) per C.9 caveat."
---

Static dead-code candidates with coverage confidence when evaluating deletion evidence.

Cross-product of **static dead** (same core as `untested-and-dead`) and **coverage** semantics with an explicit **`confidence`** column — Moat A predicate, not an engine verdict.

| `confidence` | When                                                                                                                                              |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`high`**   | No static use evidence **and** ingested `coverage` row with `coverage_pct = 0`                                                                    |
| **`medium`** | No static use evidence **and** no ingested coverage row for the symbol (`coverage_pct` treated as 0 for filtering, but not measurement-confirmed) |

Rows also include **`reason`** (`no_callers_and_zero_coverage` \| `no_callers_and_coverage_unmeasured`), **`caller_count`** (always 0 for rows that pass the dead predicate), and **`coverage_pct`** (`COALESCE` to 0).

## Prerequisite

Run `codemap ingest-coverage <coverage-final.json|lcov.info>` for **`high`** rows. With an empty `coverage` table, every row is **`medium`** — same static dead set as `untested-and-dead`, but agents can sort by `confidence` after ingest.

## Shared predicate (with `untested-and-dead`)

1. **Structural**: `is_exported = 1`, `kind = 'function'`, has a body, no matching AST calls or bound value or JSX reads. Export specifiers and bare default-export identifiers do not count as reads.
2. **Coverage filter**: `COALESCE(c.coverage_pct, 0) = 0`.

The static check excludes exact import token positions and counts other bound reads on the same line.

See the [known limits of the shared predicate](./untested-and-dead.md#known-limits). Measured zero coverage still requires review of framework entry points and other uses the index may miss.

## Suppressions

Honors `// codemap-ignore-next-line` / `// codemap-ignore-file` for **`untested-and-dead`** or **`coverage-confirmed-dead`**.

```bash
codemap query --recipe coverage-confirmed-dead --json
codemap ingest-coverage coverage/coverage-final.json
codemap query --recipe coverage-confirmed-dead --json   # high + medium rows
```
