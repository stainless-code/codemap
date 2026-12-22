---
anchor: global
category: CI / dead code / boundaries
actions:
  - type: review-for-deletion
    auto_fixable: false
    description: "Export with no detectable importer. Review the reason and evidence before deleting."
---

Exports without a detectable importer, with evidence for reviewing candidates. For reports, save a `--surface` surface and cite its signal ids.

For a report, save the surface with `codemap query --surface surface.json --recipe unimported-exports`, put each finding's `[codemap:sig_...]` token next to its claim in the report itself, and check with `codemap verify` (see `codemap skill citations`).

Named imports count by their exported name, including when the consumer uses an alias. Imports through named and star re-exports count when the barrel chain resolves to the original export. A resolved namespace import conservatively counts every export exposed by that module, including through resolved barrel chains, even if the consumer never references a particular member.

## Reading the results

- **`no_direct_import`** means the recipe found no resolved importer or matching evidence.
- **`reexport_chain_possible`** identifies a re-export path in `evidence_json`. A barrel can expose a name without any consumer importing it. Chains that cannot be resolved completely may also leave candidates in the results.
- **`unresolved_import_blind_spot`** lists unresolved named imports in `evidence_json` when the imported name matches. A different module can export the same name. Unresolved namespace imports supply no name hint.

Default exports are excluded because frameworks often load them without a visible import.

## Tuning axes for project-local overrides

- **Strip framework entry-point patterns** — add `AND e.file_path NOT LIKE '%/page.tsx' AND e.file_path NOT LIKE '%/layout.tsx' AND e.file_path NOT LIKE '%.stories.tsx'` to exclude common Next.js / Storybook conventions.
- **Filter to a directory** — add `AND e.file_path LIKE 'src/lib/%'` to scope the audit to a single owner / package.
- **Include re-exports** — drop `AND e.kind != 're-export'` if you want to flag stale re-exports too (e.g. a barrel that re-exports a symbol nobody imports anymore).
