---
"@stainless-code/codemap": patch
---

- `stale-imports` also handles imports over several lines.
- `stale-imports` keeps `React` (or your JSX factory) in a file with JSX, unless a tsconfig or a pragma says the JSX is compiled the automatic way.
- `stale-imports` no longer removes a name that a `{@link}` uses; the new column `link_only_names` names it.
- `migrate-deprecated` refuses a replacement that the imported module doesn't export.
- `migrate-import-source` also changes `export … from`.
