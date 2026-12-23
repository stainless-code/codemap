---
"@stainless-code/codemap": patch
---

Recipes that find things give better answers:

- JSX tags keep their name as written. `<Sidebar.Tab>` is `Sidebar.Tab` (it was `Tab`), and `<motion.div>` is no longer a `div`. This changes `find-jsx-usages`, `migrate-jsx-prop` and `jsx_elements.component_name`.
- `find-decorator-usage` also lists parameter decorators such as `@Body()`, shows `target_name` and `args_text`, and takes a `name`. A decorator written `@a.b` is listed as `b`, as `@a.b()` already was.
- `find-import-sites` takes a `module`: the specifier as written, or the target file.
- `find-export-sites` finds default and renamed exports by their local name too, lists the `export *` statements that pass a name on, and shows where a re-export ends (`to_file`, `to_name`, `truncated`). On a project without an index it now builds the full index.
- `barrel-chains` is removed. Use `find-export-sites` for one name, or query the `re_export_chains` table for all of them.
- `find-by-param-type` finds a type inside a longer one (`AppState` also matches `AppState | null`) and shows `type_text`. `function_params.type_text` is now the annotation as written; function types, object types and literal types were left out before.
- `type-descendants` with `file_path` lists descendants in other files too. It also lists types whose base of that name could not be resolved (`unresolved_base`).

An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
