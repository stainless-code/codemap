---
anchor: global
category: CI / dead code / boundaries
actions:
  - type: review-for-deletion
    auto_fixable: false
    description: "Exported function with zero callers AND zero test coverage — strong dead-code candidate. Verify against framework convention exports (Next.js page.tsx default exports, Storybook stories, vite.config.ts) before deleting; codemap doesn't model framework entry-points yet."
---

Exported functions with no named callers and absent or zero coverage when investigating dead-code candidates.

Combines two evidence axes:

1. **Structural**: The exported function has no matching AST call or bound value or JSX read. Calls match by resolved symbol ID or by callee spelling. Functions without a body, such as `declare function`, are left out.
2. **Runtime**: no `coverage` row OR `coverage_pct = 0` (treats both as "untested" via `COALESCE(c.coverage_pct, 0) = 0`).

Returns nothing useful until you've run `codemap ingest-coverage <coverage-final.json|lcov.info>` (Istanbul or LCOV from any test runner). Without coverage data, every uncalled exported function appears — coverage is what makes the predicate precise.

The recipe excludes import tokens by their exact positions and counts other bound reads on the same line.

## Known limits

- The callee-name fallback can group same-named exports across files. Narrow candidates by `file_path` when reviewing a package.
- Value reads include functions passed as arguments and stored for later use. A read gives evidence of use without proving runtime invocation. Export specifiers and bare default-export identifiers do not count as reads for this recipe.
- Computed member calls, qualified JSX tags, and framework entry points such as Next.js pages or Storybook stories can escape the available evidence.
