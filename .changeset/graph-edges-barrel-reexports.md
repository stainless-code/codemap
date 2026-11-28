---
"@stainless-code/codemap": patch
---

Index barrel re-exports as dependency edges. `export * from "./a"` and `export { x } from "./a"` now resolve through the import resolver and land in `dependencies`, so `affected`, `impact`, `fan-in`, cycle and boundary recipes see files reachable only through a barrel. `export *` is stored as export name `*` (was `unknown`), and `export { default as X } from "./a"` stores `default` in `re_export_imported_name` and keeps the module specifier literal so `re_export_chains` walks to the target's default export. Star barrels respect local and explicit exports, omit ambiguous names, and discover names up to 10 hops away.
