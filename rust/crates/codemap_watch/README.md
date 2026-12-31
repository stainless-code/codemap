# codemap_watch

Rings a bell when files of a project may have changed. Replaces `watcher.ts`, `native-watch-backend.ts`, `settling-paths.ts`, `tracked-exceptions.ts` and `outer-files.ts`.

```rust
let bell = Arc::new(Bell::default());
let watcher = watch(&config, &bell)?;
// Look once, then:
loop {
    bell.wait(Pace::after(quiet), is_git_at_work)?;
    // Look at the files, and update the index.
}
```

## It only rings

It never says which files have changed, and nobody trusts it when it is silent. Each question looks at the files itself (`open_current`, or `Memory` in a server), and the watcher only has that done before somebody asks. So these known traps cost a moment, and never a wrong answer:

- **macOS** reports late under load, and drops reports of large bursts.
- **Linux** drops them too when too many wait.
- **Windows** reports only that some were lost.

The system says when it lost something, and then the bell rings too.

Whoever drops the `Watcher` gives everything back to the system, and `bell.close()` sends home whoever waits. A server does that with a worktree that nobody asks about any more.

## What rings

- **Files and folders of the project,** except in folders whose name excludes even what Git tracks, such as `node_modules`, and what codemap writes itself.
- **`HEAD`, `index` and `logs/HEAD` of Git,** which change with a branch, a commit and `git add`. A second working tree has them elsewhere.
- **Files directly in the folders above,** up to the top of the repository: their `.gitignore`, `tsconfig.json` and `package.json` count too.
- **The config** in the state folder. Every question reads the recipes anew.

**Only Git knows what it ignores.** A look that finds nothing can be such a file, so the caller then lets the watcher learn (`learn_what_is_ignored`). A program that writes to `.next` all day rings once and not all day. A change of a `.gitignore`, or of the files that Git tracks, makes it forget that.

## The pace

It waits until 250 ms have passed without a change, but not longer than 2 seconds: a log file never rests. While Git holds `index.lock` it waits on, for 20 seconds at most, so a branch switch is one run. After a look that found nothing, the caller lets it rest for several times as long as the look took.

## The systems

- **Linux** has a watch for each folder, and a limit for each user (`fs.inotify.max_user_watches`). So folders that Git ignores get none. The crate `notify` would watch them all, so this part talks to the system itself, with `rustix`, which has it without `unsafe`. A new folder is watched first and read afterwards, so nothing is missed in between.
- **Windows** also reports a folder as changed when a file in it comes or goes. That doesn't ring: the file is reported too, and Git may ignore it.
- **macOS and Windows** report a whole tree at the cost of one folder. That is the crate [`notify`](https://crates.io/crates/notify). It passes on when the system has dropped something, which Node hides. Its licence is CC0-1.0.

An idle `codemap watch` takes no time of the processor and 11 MB (cal.com with 7,700 files, macOS, December 2026).

## Not here

- **`CHOKIDAR_USEPOLLING`,** and polling at all. On a network drive that reports nothing, only questions look.
- **Files outside of the repository,** such as a `tsconfig.json` that one of the project extends. The next question notices them.
