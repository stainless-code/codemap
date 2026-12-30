# codemap_index

`codemap --full`: reads all files at once on several threads, stores their rows in the order of the paths, and then everything that is derived from them, in one transaction. Port of `run-index.ts` and `indexFiles(fullRebuild = true)`, `index-lock.ts`, `churn-ingest.ts`, `churn-file.ts`, `index-settings.ts` and `parse-worker-core.ts`.

## The first index

It is written to `index.db.new`, without the log of SQLite, and gets its name when it is complete. `CODEMAP_LOG_FIRST_INDEX=1` writes it like a later one, to measure what that saves.

## Files that a parser can't take

A thread has 128 MB of stack, and only what it uses takes memory. A stylesheet with more than 4,000 open brackets isn't parsed at all, because nothing can catch a stack that is too small. A panic is caught. A file that takes too long keeps its thread, and a new thread takes its place. In all three cases the file is stored as text, with the message of the TypeScript version in `parse_errors`. The words of a panic are in `errors.log`.

## Meta rows

Written: `schema_version`, `clones_enabled`, `clones_settings`, `index_settings`, `last_indexed_commit`, `indexed_at`, `files_listed_at`, `file_count`, `project_root`, `index_coverage`, `churn_*`.

Not yet, because they need the resolver, the tsconfigs and the packages: `index_fingerprint`, `tsconfig_files`, `tracked_manifests`, `import_folders`, `resolution_coverage`. Without a fingerprint, the TypeScript version takes such an index for outdated and builds it again.

## Bugs of the TypeScript version, copied

- **`keeping the churn already in the index` isn't true for a full run.** The table was just deleted. A `churn.file` that names only files outside of the index gives an empty `file_churn`, although Git has the history. Case `churn from a file about others`.
- **The summary says `file_churn: 0`,** because it counts before the churn is stored.
- **A script that takes too long** is stored with an empty `content_hash`, 0 lines and the language `text`. A stylesheet keeps all three, and its markers.
- **A `git log` of more than 64 MB** gives an empty `file_churn` and `[churn] skipped: git log failed (unknown)`.
- **A fraction ends the run.** `{"commit_count": 1.5}` in the `churn.file` leads to `cannot store REAL value in INTEGER column file_churn.commit_count`, and there is no new index. It is the only row from outside that the schema can refuse.

## Differences

- `export const a = <b \ />;` and `<\u0061 />`, a backslash in a JSX tag, are syntax errors here, and the file keeps its rows. In the TypeScript version, the npm package of oxc writes a JSON for such a file that can't be read. The file is stored as text, with `parser threw: JSON Parse error: …`. Bun and Node word that error differently.
- Code that is nested or chained thousands of levels deep, like `x()()()…`, is read. The TypeScript version gives up on it, with `nested too deeply to parse` or `Maximum call stack size exceeded.`
- A file over the time limit there can be fast enough here, for example a stylesheet with 30,000 variables.
- `.x{grid-template-rows:1px;grid-template-columns:2px;grid-template-areas:}` crashes the CSS parser of the TypeScript version when it writes the stylesheet again. Here nothing is written, so the file has its rows.
- A stylesheet with some 2,000 to 4,000 open brackets is parsed. The TypeScript version crashes on it, depending on the stack of the runtime.
- `--with-clones` only gives a note: looking for copied code isn't ported.
