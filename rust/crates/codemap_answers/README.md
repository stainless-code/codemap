# codemap_answers

What every answer needs, for commands and for servers. A crate that answers a question takes `&Connection`, `&Config` and what is asked, and returns data. It never prints.

```rust
// `codemap_index::open_current` brings the index up to date and refuses one that can't answer.
let Opened { db, freshness } = open_current(&config, &need, &mut report)?;
let rows = Rows::read(&db, sql, &[]).map_err(|error| errors::message(&error))?;
```

- **`Rows`** are the rows of SQL, with `to_json()` as in `JSON.stringify` and `to_table()` as in `console.table` of Node.
- **`errors::message`** has the words of SQLite. `errors::explain` adds a hint for a query that a person wrote.

In `apps/codemap`, a command opens the index with `open::open_index`, which prints the notes about it. `output::fail` prints why there is no answer, as text or as JSON, and gives the exit code.

## Differences

- A locked index is waited for in one go, for 0.6 s in all. The message doesn't count attempts.
- SQLite's words for too many or too few values are those of Node. Bun has others.
