# codemap_plan

`codemap query --recipe <id> --print-plan`: which files a run of a recipe needs. Port of `query-planner.ts` and `cmd-query-plan.ts`.

```rust
let plan = Plan::make(&config, &recipe, &values)?; // the index as it is, or the files on the disk
plan.files;                                        // Ok(paths), or Err(why it takes the whole project)
print(plan);                                       // in words, or plan.to_json()
Plan::part_for(&config, &recipe, &values)?;        // the files for a first answer, for codemap_index::open_part
```

It writes nothing, and it doesn't bring the index up to date.

| Module        | What it does                                                                 |
| ------------- | ---------------------------------------------------------------------------- |
| `by_name`     | recipes about a symbol: files that declare or name it, and those around them |
| `by_file`     | recipes about files: these files, what they import and who imports them      |
| `index`       | opens the index if it can answer, or says why not                            |
| `mentions`    | looks for a name in the text of all files                                    |
| `name_checks` | whether the SQL compares names with one exact value                          |
| `part`        | the files for a first answer, if a part of the project is enough             |
| `graph`       | the queries                                                                  |

**Without an index,** `codemap_index::read_imports` reads only the imports, into an index in memory. So the same queries answer both ways.

`tests/cases.json` has the files that the TypeScript version chooses without an index, for 53 questions. `src/plan-cases.test.ts` checks that it still does. Where this version is right with fewer files, `here` has them, and `why`.

## Different from TypeScript

- **Imports are parsed, not searched for in the text.** `"from './a'"` in a string or a comment is no import. `vi.mock("./a", factory)` doesn't count either: it loads nothing, and the index has no edge for it.
- **Comments in the SQL of a recipe don't count.** `migrate-deprecated` has the word `name` in one, so TypeScript takes it for a pattern and asks for the whole project.
- **Importers of a file that is gone** are in the plan with an index, too, and not only without one.
- **Every kind of import counts**, also a type such as `import("./a").A` and an import of a file that Git ignores, with and without an index. `dependencies` has neither.
- `name IN (?1, ?2)` is as exact as `name IN (?, ?)`.
