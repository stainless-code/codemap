# codemap_impact

How things hang together: who calls a function and what it calls, the way from one function to another, and what is around a symbol. It ports `impact-*.ts`, `possible-calls.ts`, `trace-engine.ts`, `module-object-uses.ts` and what they use from `src/application/`.

```rust
let question = ImpactQuestion { target: "Store.save", ..ImpactQuestion::default() };
let impact = find_impact(&db, Some(&config), &question)?; // `impact`
let way = trace(&db, &config, &TraceQuestion { from: "start", to: "save", ..Default::default() })?;
let around = explore(&db, &config, &ExploreQuestion { names: &names, ..Default::default() })?;
```

One function for each question. It takes the open index and gives data for `serde`. As JSON, the data is what `--json` and the servers give today; `Impact` also has a `Display`, the text of the command. `Problem::Refused` is a question that can't be answered as it is asked.

Other crates also use `find_module_object_uses`, `all_module_object_uses` (the rows of the table `module_object_uses`), `ClassMembers`, `find_symbols`, `SourceReader` and the shared conditions in `sql`.

## How it works

1. **`walk`** goes from the target step by step: calls that certainly lead to it, calls through an interface or a base class, and calls of which only the name fits. A caller is listed where it is most certain.
2. **`possible_calls`** looks for callers that the walk can't see, and says what it couldn't check: a name on an object of unknown class, a function or its whole module passed on, an import that leads to no file.
3. **`properties`** and **`target_kind`** answer for targets that nobody calls.
4. **`answer`** puts it together, sorts the near rows first and says in words how many, how sure and where.

The longer queries are `.sql` files beside the code that asks them, with shared conditions in `{braces}`. Rows without an `ORDER BY` come in the order of the joins, which `CROSS JOIN` fixes.

## Checks

```bash
just outside src/cli/cmd-impact*.test.ts
bun tasks/compare-impact.ts <folder with index.db> <project> [questions] [seed]
cargo run --profile fast -p codemap_impact --example module_object_uses <index.db>
```

`compare-impact.ts` asks both versions the same random questions about a real project, with random options, and compares the answers as text and as JSON.

## Differences

- **The order of the fields in JSON.** Rows of `matches` have one order here; in the TypeScript version it depends on the kind of the row.
