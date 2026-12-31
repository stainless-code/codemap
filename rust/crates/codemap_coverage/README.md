# codemap_coverage

`codemap ingest-coverage`: stores which statements of a function a test run has reached, from a report of Istanbul, LCOV or V8. Port of `ingest-coverage-run.ts` and `coverage-engine.ts`.

```rust
let request = Request { path, is_runtime: false, is_confined: false, strip_prefix: None };
let summary = ingest(&mut db, &config.root, &request)?;
```

`db` has to be open for writing. A server sets `is_confined`: then nothing outside of the project is read, not even through a link. `summary` is what `--json` prints and what a server sends.

## Reports of a package

The report of `packages/foo` often says `src/index.ts`. So relative paths may count from each folder between the project and the report. The one with the most files in the index wins, and of two with equally many the one closer to the report (`counted_from`).

## Reports of a checkout elsewhere

A report from a build server or a container starts all paths with a folder that isn't here (`elsewhere.rs`). `strip_prefix` names it. Without that, `ingest` tries each folder that all paths have in common, and drops one if

- no path of the report belongs to this checkout, also not to another part of its repository,
- at least nine of ten files are in the index without it,
- and no other folder gives other files.

Otherwise it drops nothing, and `possible_prefixes` has the folders that somebody can choose from. If the project is a folder of its repository, both the top and the project can be the start. Only paths are compared. No file outside of the project is read.

## Differences

- **Code that Node.js compiles while it runs,** such as TypeScript with an `enum`, or `dist/a.js` with a source map. `NODE_V8_COVERAGE` has the places of the code that ran. They are led back with the source map that Node.js writes beside them (`source_map.rs`). The TypeScript version takes them for places in the source: in our example, a function that never ran has 75 %. Without a usable map a file is left out: `skipped.compiled_files`. The same goes for an Istanbul report that still has an `inputSourceMap`.
- **Files that changed after the report was written** are named (`changed_files`), because its lines may belong to other functions by now. Less than a second doesn't count. Later answers say so too: `OUTDATED_FILES` is for the recipes about coverage and for `codemap file`. The index keeps one time for all reports, that of the last one. So a file from an older report that changed before the last one was written isn't noticed.
- **`SF:file:///…/a.ts`, and `src\a.ts` from Windows on another system,** are found.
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
