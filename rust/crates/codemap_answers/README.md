# codemap_answers

What every answer needs, for commands and for servers. A crate that answers a question takes `&Connection`, `&Config` and what is asked, and returns data. It never prints.

```rust
// Refuses if there is no index, or an old, unfinished, locked or damaged one.
let index = Index::open(&config, "codemap show")?;
// Only for a question about the whole project.
index.freshness.coverage.check("codemap show")?;
let rows = Rows::read(&index.db, sql, &[]).map_err(|error| errors::message(&error))?;
```

- **`Unusable`** says why there is no index. A new run helps in all cases but `Unreadable`.
- **`Freshness`** goes with the answer: `notes()` for a person, or as JSON, the `index_freshness` of the servers.
- **`Rows`** are the rows of SQL, with `to_json()` as in `JSON.stringify` and `to_table()` as in `console.table` of Node.
- **`errors::message`** has the words of SQLite. `errors::explain` adds a hint for a query that a person wrote.

In `apps/codemap`, a command opens the index with `open::open_index`. It makes a new one if there is none that can answer, and prints the notes. `output::fail` prints why there is no answer, as text or as JSON, and gives the exit code.

## Differences

- A locked index is waited for in one go, for 0.6 s in all. The message doesn't count attempts.
- SQLite's words for too many or too few values are those of Node. Bun has others.
