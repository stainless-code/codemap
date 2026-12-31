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

### A question to a server

A look starts Git four times and compares the times of all files: 300 ms and more than a second of the processor with 38,000 files. A server remembers what its last look depended on (`Memory`), if that look found nothing to do. The next question only compares times, see [`codemap_disk`](../codemap_disk/README.md). If everything is the same, the look would find the same, so it is left out. If a file of the index has another time, it takes a run, which looks for itself: the server doesn't look before it. If anything else differs, the look runs as always. Nobody tries to be clever with only the changed file.

What belongs to it:

- **What goes through the door of `codemap_disk`:** the files of the index, every folder in which a new file would count, manifests, tsconfigs and what they extend, lockfiles, `node_modules`, and the folders that imports lead to.
- **What Git goes by:** its index, its settings with all that they include, every ignore file, and the branch that `HEAD` names, loose, packed or in a `reftable`. So the commit is known without asking.
- **The index itself:** its `meta` rows, how many files it has, and when the last one was read.
- **The settings,** and the names in the state folder that codemap didn't write.

If nobody can say what an answer depends on, nothing is remembered, and each question asks Git as before: with a repository that only `GIT_DIR` names, or if a variable such as `GIT_CONFIG_GLOBAL` has a relative path. A program that writes into `index.db` itself isn't noticed.

It lives only in the memory of the server. One question at a time looks or compares. Those that come meanwhile share the next one, and never the one that goes on: that may have missed an edit from before them.

A look that is remembered opens every folder once more after Git, because Git doesn't name them. So that comes last, and only if there was nothing to do.

**After a run, nobody looks again.** The run is a program of its own, and it has just looked at everything. As soon as the index is up to date it says so, and the question gets its answer. Then it hands over to the server that has started it what it looked at (`hand_over.rs`):

- It runs the same look once more, with the new index, but with what Git has said already. Only if there is nothing to do does it hand over anything. The folders, which have to be opened once more, it opens on another thread while it writes the index.
- The text has the paths and the clock from before the first look, and no times. The server asks the disk itself for those. Each has to be older than that clock, as after a look of its own. So whatever changes while the run works or writes this down makes it worthless, and the next question looks.
- A text that isn't complete, or comes from another version, doesn't count. The next question waits for it, since a look takes longer.

A new index, and a project without Git, have nothing to hand over. After a change the watcher of the server looks by itself, if somebody has asked in the last ten minutes. So a second after an edit, a question only compares times.

With the same state it also remembers which files Git lists (`KnownFiles`), once somebody has asked. `show` needs them for a name that no symbol has, to say which lines of code have it. If Git lists files in too many folders that codemap leaves out, such as a `vendor` that nobody ignores, nobody would notice a new one there. Then Git is asked each time.

### A question by command

A command finds out in the same way whether anything has changed, but it goes by a file, because the one before it is gone: `index.db.seen` (`on_disk.rs`). A look that found nothing to do writes it, and so does a new index. In webpack, with 119,000 files, a command then takes 0.15 s instead of 2.8, and in n8n 0.05 instead of 0.5.

**It counts as not there,** and the command looks as always, if any of this is so:

- Another run has written to the index since. Each run gives it a random number (`run` in `meta`).
- The file or the index is another file of the disk (`dev` and `inode`) than when it was written: a copy, a checkout, the folder of another worktree. So nobody can check in a file that says "nothing has changed".
- A variable is different that begins with `GIT_` or `CODEMAP_`, or `HOME`, `XDG_CONFIG_HOME`, `DEVELOPER_DIR` or `SUDO_UID`, or it is another `git`, another user, another version of codemap, or another setting. The file has only a hash of the variables, because CI hands tokens to Git in them.
- It is damaged, or can't be read. Nobody hears of that, nor if it can't be written.

It is written elsewhere and then renamed, so two commands at once don't mix. On Windows there is none, because Rust doesn't tell the number of a file there.

**A look goes by the one before it** as far as that is still true. Folders that are as they were aren't read again, and while the files for the settings of Git are the same, nobody asks Git for them. So all of this costs a command less than 5 %: with 49,000 paths, 6 ms right after an edit, and about 25 ms for the look that writes the file.

### An answer that only needs some files

```rust
let choose = || Ok(Some(Part { files, anchors, project })); // `Ok(None)`: all of them
let Opened { db, freshness } = open_part(&config, &need, &choose, &mut |line| /* … */)?;
```

Without a complete index, `open_part` reads only these files. The index is `partial` then, and the next such question adds its own files and looks at the others again. A question about the whole project makes it complete. `choose` may read the whole project, so it never runs if the index is complete.

With `"autoIndex": false` nothing is read, and a partial index answers only if it holds all these files as they are now.

It becomes a whole run if the settings have changed, or if a file of the index still exists but doesn't belong to the project any more.

### The code of a symbol

`SymbolReader` gives the lines of a symbol, for `show`, `explore`, `trace` and `context`. An index that isn't updated knows old lines, and they can belong to another function by now. So if the file has changed, it parses that file again, in memory, and looks for a symbol with the same name, kind and parent. If there is exactly one, it gives its code and its lines of now. Otherwise there is no code, but a `note` that says why.

### An answer that only follows imports

`open_imports` doesn't make an index if there is no complete one. A server uses `open_only_imports`, which can be stopped on the way. It reads the imports, exports and tests of all files into memory with `read_imports`, which takes about a fifth of the CPU time of a whole index: 15 s instead of 76 s for the 38,000 files of n8n. `affected` uses it.

## An update

After each one, the index has the same rows as a new one. Only the numbers of the rows can differ. That is what `tests/updates` and `tasks/updates.ts` check.

1. **`inspect.rs` looks at the project:** what Git knows, the times of the files, the fingerprint. This takes most of the time: 350 of 380 ms for a question in n8n, with 38,000 files. `git status` alone takes 320 of them, because it opens all 8,200 folders to find new files, one after the other. Everything that doesn't need its answer runs beside it. It doesn't get faster in parts: macOS hardly opens folders in parallel. Nor with `core.untrackedCache`: Git doesn't use that if somebody asks for ignored files, and a `package.json` among them counts. It decides whether an update is possible. `changes.rs` reads the files that may differ and compares their hashes.
2. **`update.rs` replaces the rows of the changed files.** A symbol that others see as before keeps its number, so nothing that leads to it has to be written again.
3. **It resolves imports again** only where the answer can be another one: `codemap_modules::Moves`.
4. **It links names again** in the files that the change reaches, see `codemap_names`.
5. **It leaves alone what can't have changed:** cycles, chains, packages, the churn.

A new index is made if another version wrote the old one, if settings, manifests or tsconfigs count differently, if Git doesn't know the commit of the index, or if so many files have changed that it is faster.

All of it is one transaction, so an update that is killed leaves the index as it was.

### Reading ahead

The rows of one file lie together, but their entries in the indexes by name are all over `index.db`. If the system doesn't have the file in memory, for example because other programs needed the room, an update waits for thousands of small reads, one after the other. So from ten changed files on, a thread reads all of it once while the update begins (`read_ahead.rs`).

Median of six switches of a branch and back, on a Mac Studio that had other work (load 16 to 50):

| Files that differ        | n8n, 4.9 GB | with it | vscode, 6.0 GB | with it |
| ------------------------ | ----------- | ------- | -------------- | ------- |
| 10, index not in memory  | 5.5 s       | 3.1 s   | 6.7 s          | 3.0 s   |
| 20, index not in memory  | 8.2 s       | 2.9 s   | 9.7 s          | 3.4 s   |
| 150, index not in memory | 18.3 s      | 5.9 s   | 24.1 s         | 9.2 s   |
| 150, index in memory     | 3.9 s       | 3.5 s   | 8.6 s          | 5.4 s   |

- **It stops at once if the file is in memory.** A hundred samples tell: each takes 1 µs from memory, and 115 µs from the disk of that Mac. Without this look, the large reads got in the way of the small ones: 0.5 s with 20 files.
- **It needs twice the size of the file as free memory,** and counts the limit of a container. A limit that only systemd sets isn't seen, so there it reads ahead although the memory is too small. That does no harm: with this check switched off, in a container with less memory than the index (300 MB for 354 MB), updates took 2.2 s instead of 2.5 s, and nothing was killed. The system gives up the pages of the file first.
- **It never closes the file.** On Unix, a program that closes a file loses all locks that it has on it, also those of SQLite, and another program could remove the log of an update that is going on. `the_locks_of_the_update_stay` holds that.

`open_current` looks without a lock first. That look still counts once it has the lock, but only if it got it at once and nobody has written since.

## A file that isn't an index

`databasePath` can lead anywhere, also to the database of another program. **codemap never writes to a file that it doesn't know as an index, and never deletes one.** `Session` checks that for every run, with a message that names the setting. `codemap_db::open` and `codemap_db::delete` check it again, for whatever comes later. `codemap_db/src/own.rs` decides:

- **An index of this version** has the `application_id` of codemap in the header of the file.
- **An older one** has only tables that some version of codemap had, and `files` or `query_baselines` with the columns of codemap. One table more, and it isn't ours. So if you remove a table from the schema, add it to `EARLIER`.
- **A file with nothing in it** is fine: 0 bytes, or a database without any table. The first run of an older version leaves that when it is killed.

The next index is written beside the old one, with the ending `.codemap-new`, because `mine.db.new` could be somebody's file. `codemap unlock` leaves an `index.lock` that codemap didn't write.

**codemap follows no link in its state folder,** because a repository can bring one. `index.db` and the files that SQLite puts beside it are refused if one of them is a link. `errors.log`, `index.lock`, `.gitignore` and `audit-cache` take the place of a link. Whoever adds a file writes it with `state::write_own` or `state::append_own` from `codemap_project`.

### A damaged index

A full disk or a computer that stops can leave an index that SQLite can't read: cut off, or with zeros in it. `state_dir/index.db` is the place of codemap alone, so **what can't be read there gives way to a new index**. Every run does that, also one for an answer, and says so. What `query_baselines`, `coverage` and `recipe_recency` still have is kept, and a table that can't be read is named as lost. `databasePath` can lead to somebody's damaged database, so there codemap refuses and names the setting. A healthy database of another program is refused in both places.

SQLite finds damage only in the pages that it reads:

- **A run** that meets it begins once more, with an empty index: `with_repair` in `database.rs`.
- **A question** that meets it fails. The program or the server then replaces the index, and the next question gets an answer: `replace_if_damaged`. With `autoIndex: false` it stays until somebody runs `codemap --full`.

The TypeScript version refuses a damaged index until somebody deletes it.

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

- **What stays behind:** baselines, coverage, the recipes used last, and the options chosen there. The three tables are listed in `codemap_db/src/saved.rs`. What an incomplete index has in them goes into the copy that takes its place.
- **What isn't copied:** an index that somebody else owns, or that a link leads to.
- **`codemap_db::copy`** takes no time on a disk that can clone, also while another program writes.

## The first index

Whatever begins an index works on a draft beside it: a whole run, the first question that needs only some files, `--files`, and the copy for a worktree. It gets its name when all of it is done. So a run that is killed leaves no index, or the one from before. `draft.rs` is for those that take several transactions.

The draft is `index.db.codemap-new`. A whole run writes it without the log of SQLite. `CODEMAP_LOG_FIRST_INDEX=1` writes it like a later one, to measure what that saves.

**A whole run begins in a new millisecond** (`after_now`). The first one makes `.codemap`, which changes the folder of the project. In the same tick of the clock that would count as a change after the run began, and the next question would run an update for nothing.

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
- **A changed file never shows the code of something else.** With `"autoIndex": false`, somebody adds a line at the top of `a.ts`. Then `codemap show save --source` shows `save` as it is now, at its new lines, and still says `[STALE]`, because the rest of the answer comes from the index. The TypeScript version shows what stands in the old lines: here all of `save` but its end, and after a larger edit another function. If `save` is gone, the answer is a note in the place of the code:

  ```text
  a.ts has changed since the last index, and has no function `save` any more.
  ```

- **With `"autoIndex": false`, `show` answers from a partial index** if that holds every file with the name, as recipes do. The TypeScript version refuses. If such a file has changed since, both `show` and a server refuse, instead of answering with the old lines.
- **A database of somebody else stays as it is.** With `databasePath: "../app.db"`, the TypeScript version writes its tables beside those of the other program, and replaces the ones with the same name. Here every command refuses.
- **A folder that can't be written to doesn't matter** as long as its index is up to date. The TypeScript version refuses to answer.
- `export const a = <b \ />;` and `<\u0061 />`, a backslash in a JSX tag, are syntax errors here, and the file keeps its rows. In the TypeScript version, the npm package of oxc writes a JSON for such a file that can't be read. The file is stored as text, with `parser threw: JSON Parse error: …`. Bun and Node word that error differently.
- Code that is nested or chained thousands of levels deep, like `x()()()…`, is read. The TypeScript version gives up on it, with `nested too deeply to parse` or `Maximum call stack size exceeded.`
- A file over the time limit there can be fast enough here, for example a stylesheet with 30,000 variables.
- `.x{grid-template-rows:1px;grid-template-columns:2px;grid-template-areas:}` crashes the CSS parser of the TypeScript version when it writes the stylesheet again. Here nothing is written, so the file has its rows.
- A stylesheet with some 2,000 to 4,000 open brackets is parsed. The TypeScript version crashes on it, depending on the stack of the runtime.
