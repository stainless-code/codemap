# codemap_recipes

The recipes of codemap and of a project: SQL with a name, parameters and a text. Port of `recipes-loader.ts`, `query-recipes.ts`, `recipe-params.ts`, `apply-command-template.ts` and `recipe-recency.ts`.

```rust
let catalog = Catalog::load(&config.state_dir);
let recipe = catalog.find("fan-in").ok_or_else(|| catalog.unknown("fan-in", "codemap"))?;
let values = recipe.resolve(&given, Some(&config.root))?;
let rows = Question { sql: &recipe.sql, recipe: Some(&recipe), values: &values.0, changed_files: None }.rows(&db)?;
let actions = recipe.actions_for(&given);
```

- **`templates/recipes` is compiled in** by `build.rs`. A new recipe is two files there, and no line here. `recipes/` in this crate has those that the TypeScript version can't run: `remove-export-keyword`. They go to the others with the switch.
- **A recipe of the project** in `.codemap/recipes` takes the place of one of codemap with the same id, also if it can't be used. `notes` says which can't.
- **Every recipe of codemap takes `row_limit`.** Where the file has none, `with_row_limit` adds it as the last parameter, with a `LIMIT` and all rows as the default. So a new recipe needs no line for it. `resolve_edits`, for `codemap apply`, refuses it: half of a change can break the code. TypeScript refuses the parameter in these recipes.
- **Paths in parameters** count from the project. `read_typed` reads those that a person typed, which count from the current folder.
