# codemap_coverage

`codemap ingest-coverage`: stores which statements of a function a test run has reached, from a report of Istanbul, LCOV or V8. Port of `ingest-coverage-run.ts` and `coverage-engine.ts`.

```rust
let request = Request { path, is_runtime: false, is_confined: false };
let summary = ingest(&mut db, &config.root, &request)?;
```

`db` has to be open for writing. A server sets `is_confined`: then nothing outside of the project is read, not even through a link. `summary` is what `--json` prints and what a server sends.

## Differences

- **Several records about one file count once.** Two reports that were put together with `cat`, or one with a record for each test:

  ```text
  SF:a.ts
  DA:2,0
  end_of_record
  SF:a.ts
  DA:2,3
  end_of_record
  ```

  The TypeScript version stores 1 of 2 lines, 50 %. Here line 2 has run: 1 of 1. A function counts as never called only if no record has a call.

- **`skipped: 1 file(s) that are not in the index`** instead of `1 unmatched file(s) outside project root`, which isn't what they are.
- **A file such as `..a.ts`** at the top of the project isn't outside of it.
- **An index of an older version** is refused, with the usual message. Its functions may be wrong.
- **Entries of an Istanbul report that say nothing useful**, such as a statement without a place, are left out. The TypeScript version stops with `undefined is not an object`.
- **A report on a path with a link in it** (`/tmp` on macOS) matches the paths that V8 writes, because the project is taken with all links followed.
- A dangling link gives `path not found`, also to a server. It was `path escapes via symlink`.
- A report that can't be read says so in our words, not in those of Node or Bun.
