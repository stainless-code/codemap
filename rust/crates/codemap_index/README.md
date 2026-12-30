# codemap_index

Makes an index of a project and keeps it up to date. Port of `run-index.ts`, `index-engine.ts`, `index-freshness.ts`, `index-lock.ts`, `churn-ingest.ts`, `churn-file.ts`, `index-settings.ts` and `parse-worker-core.ts`.

- **`run_full`,** `codemap --full`: reads all files at once on several threads, stores their rows in the order of the paths, and then everything that is derived from them, in one transaction.
- **`run_update`,** `codemap`: reads only what has changed, or makes a new index if that is faster or the only way.
- **`run_files`,** `codemap --files`: reads only the named files. Without an index it makes one that holds only these.

## An answer

Every command and every server opens the index with `open_current`:

```rust
let need = Need { reader: "impact", churn: false, no_update: false };
let Opened { db, freshness } = open_current(&config, &need, &mut |line| /* a note for stderr */)?;
freshness.iter().flat_map(Freshness::notes).for_each(note);
```

- **It compares the index with the files first,** and updates it if they differ. If they don't, it needs no lock and waits for nobody.
- **`db` can only read, and is in a transaction.** All that it reads comes from one moment, also while another program writes. So don't begin another one, and open a new one for each answer.
- **`freshness` is missing if the index was up to date.** Otherwise it goes into the answer as `index_freshness`, and its `notes` to stderr.
- **`churn: false`** if the answer reads neither `file_churn` nor `meta`. A new commit then needs no run.
- **`no_update`** is `--no-auto-index`. With `"autoIndex": false` in the config, `freshness` says how far the index is behind. `query` sets `no_update` there too, as today, and compares only the commits.

### An answer that only needs some files

```rust
let choose = || Ok(Some(Part { files, anchors, project })); // `Ok(None)`: all of them
let Opened { db, freshness } = open_part(&config, &need, &choose, &mut |line| /* … */)?;
```

Without a complete index, `open_part` reads only these files. The index is `partial` then, and the next such question adds its own files and looks at the others again. A question about the whole project makes it complete. `choose` may read the whole project, so it never runs if the index is complete.

With `"autoIndex": false` nothing is read, and a partial index answers only if it holds all these files as they are now.

It becomes a whole run if the settings have changed, or if a file of the index still exists but doesn't belong to the project any more.

### An answer that only follows imports

`open_imports` doesn't make an index if there is no complete one. It reads the imports, exports and tests of all files into memory with `read_imports`, which takes about a fifth of the CPU time of a whole index: 15 s instead of 76 s for the 38,000 files of n8n. `affected` uses it.

## An update

After each one, the index has the same rows as a new one. Only the numbers of the rows can differ. That is what `tests/updates` and `tasks/updates.ts` check.

1. **`inspect.rs` looks at the project:** what Git knows, the times of the files, the fingerprint. This takes most of the time: 100 of 150 ms for one edit in cal.com, with 7,700 files. It decides whether an update is possible. `changes.rs` reads the files that may differ and compares their hashes.
2. **`update.rs` replaces the rows of the changed files.** A symbol that others see as before keeps its number, so nothing that leads to it has to be written again.
3. **It resolves imports again** only where the answer can be another one: `codemap_modules::Moves`.
4. **It links names again** in the files that the change reaches, see `codemap_names`.
5. **It leaves alone what can't have changed:** cycles, chains, packages, the churn.

A new index is made if another version wrote the old one, if settings, manifests or tsconfigs count differently, if Git doesn't know the commit of the index, or if so many files have changed that it is faster.

All of it is one transaction, so an update that is killed leaves the index as it was.

`open_current` looks without a lock first. If nobody has written since, that look still counts once it has the lock.

## The lock

`index.lock` holds the number of the program that writes. A small model (TLA+) of two runs, a server that stops its run, and a lock left by a dead program was checked against these rules. They have to hold after every change of `lock.rs`:

- Only one run writes at a time.
- An index under its real name is whole.
- When a run has finished, there is an index.
- Nobody waits forever.

The first three broke when a run looked at a dead lock and deleted it in two steps:

- **Two runs write.** A and B see the same dead lock. A deletes it and takes the lock. B deletes the lock of A and takes it too. Both write to `index.db.new`, and when A gives that file its real name, B is still writing it.
- **No index is left.** The same, but B finishes too. It deletes the index to make room for its own file, which A has already renamed.

So whoever deletes the lock of another program does it in `remove_if`, which only one program at a time can enter, and which looks again inside. The model leaves out `unlock --force`, a run that lives for more than 4 hours, network drives that can't lock, and the TypeScript version, which doesn't know about `remove_if`.

## A worktree

Without a complete index, a run first looks at the other worktrees of the repository. It copies the index whose commit differs in the fewest files, and then updates the copy. So the first question in a new worktree doesn't wait for a whole run. `Started from a copy of …` says so, or why the nearest one can't be copied.

- **What stays behind:** baselines, coverage, the recipes used last, and the options chosen there.
- **What isn't copied:** an index that somebody else owns, or that a link leads to. And nothing replaces an incomplete index in which somebody has saved something.
- **`codemap_db::copy`** takes no time on a disk that can clone, also while another program writes.

## The first index

It is written to `index.db.new`, without the log of SQLite, and gets its name when it is complete. `CODEMAP_LOG_FIRST_INDEX=1` writes it like a later one, to measure what that saves.

## Files that a parser can't take

A thread has 128 MB of stack, and only what it uses takes memory. A stylesheet with more than 4,000 open brackets isn't parsed at all, because nothing can catch a stack that is too small. A panic is caught. A file that takes too long keeps its thread, and a new thread takes its place. In all three cases the file is stored as text, with the message of the TypeScript version in `parse_errors`. The words of a panic are in `errors.log`.

## Meta rows

Written: `schema_version`, `clones_enabled`, `clones_settings`, `index_settings`, `last_indexed_commit`, `indexed_at`, `files_listed_at`, `file_count`, `project_root`, `index_coverage`, `churn_*`.

From `codemap_modules`: `index_fingerprint`, `tsconfig_files`, `tracked_manifests`, `import_folders`, `resolution_coverage`.

## Bugs of the TypeScript version, copied

- **`keeping the churn already in the index` isn't true for a full run.** The table was just deleted. A `churn.file` that names only files outside of the index gives an empty `file_churn`, although Git has the history. Case `churn from a file about others`.
- **The summary says `file_churn: 0`,** because it counts before the churn is stored.
- **A script that takes too long** is stored with an empty `content_hash`, 0 lines and the language `text`. A stylesheet keeps all three, and its markers.
- **A `git log` of more than 64 MB** gives an empty `file_churn` and `[churn] skipped: git log failed (unknown)`.
- **A fraction ends the run.** `{"commit_count": 1.5}` in the `churn.file` leads to `cannot store REAL value in INTEGER column file_churn.commit_count`, and there is no new index. It is the only row from outside that the schema can refuse.

## Differences

- **An edit doesn't read the history again.** The TypeScript version deletes the churn of an edited file, asks Git for it and says `[churn] file_churn merged: 1 files`. Its summary then lacks that file in `file_churn`. Here only a new file or a new commit leads to that.
- **A dead lock goes to one run only.** After a crash, or when an editor starts several servers again, two programs can find the same `index.lock` of a run that is gone. In the TypeScript version both delete it, and the second one deletes the lock that the first has just taken. Then both write. Here one of them has to wait. Together with a TypeScript version on the same index, that still can happen.
- **`--files` says `Targeted reindex: 1 files`,** without `(setup 3ms)`, and `can't be read (not a directory)` instead of `(ENOTDIR)`.
- **`--performance` has the phase `look`,** the search for what has changed. In the TypeScript version it is in no phase. And a phase can need less than the 20 MB of memory that Bun starts with.
- **With `"autoIndex": false`, `show` answers from a partial index** if that holds every file with the name, as recipes do. The TypeScript version refuses. If such a file has changed since, both `show` and a server refuse, instead of answering with the old lines.
- **A folder that can't be written to doesn't matter** as long as its index is up to date. The TypeScript version refuses to answer.
- `export const a = <b \ />;` and `<\u0061 />`, a backslash in a JSX tag, are syntax errors here, and the file keeps its rows. In the TypeScript version, the npm package of oxc writes a JSON for such a file that can't be read. The file is stored as text, with `parser threw: JSON Parse error: …`. Bun and Node word that error differently.
- Code that is nested or chained thousands of levels deep, like `x()()()…`, is read. The TypeScript version gives up on it, with `nested too deeply to parse` or `Maximum call stack size exceeded.`
- A file over the time limit there can be fast enough here, for example a stylesheet with 30,000 variables.
- `.x{grid-template-rows:1px;grid-template-columns:2px;grid-template-areas:}` crashes the CSS parser of the TypeScript version when it writes the stylesheet again. Here nothing is written, so the file has its rows.
- A stylesheet with some 2,000 to 4,000 open brackets is parsed. The TypeScript version crashes on it, depending on the stack of the runtime.
