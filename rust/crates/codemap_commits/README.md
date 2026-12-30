# codemap_commits

Other commits than the one that is checked out: which files changed since then, and an index of what the project was there. Port of `git-changed.ts`, `commit-files.ts`, `base-cache.ts`, `base-files.ts`, `base-mirrors.ts`, and with `codemap_index` of `base-index.ts` and `index-copy.ts`.

```rust
let commit = merge_base(root, "origin/main")?;
let changed = changed_since(place, &commit, true)?;
let old = OldSettings::read(&location, &commit, &mut warn)?;
let base = Base { config: &config, commit: &commit, user: &old.user, with_all_files: false };
let BaseIndex { db, .. } = base.open()?;
```

- **`Base::open`** writes the files of the commit into `<state>/audit-cache/`, indexes them there, and finds that index again the next time. Files that aren't indexed are written empty: they only have to exist. `node_modules` are links into the project, so an import of a package leads to the same place on both sides.
- **A new base starts with a copy of the project's index** (`codemap_index::index_commit`), and only the files that differ are read again. If more differ than an update is worth, or if the index was made with other settings, all files are read. `Base::open_with` brings the index of the project up to date before.
- **An index belongs to a commit and its settings.** Other settings, another folder in the repository or other installed packages make a new one. `tidy_cache` keeps the latest and what another process still builds.
- **What other versions and stopped runs left goes with the first command that writes to the state folder**, whether somebody asks for a base or not (`codemap_index::remove_old_bases`): it holds old texts of files. A folder whose index a program has open stays until a later command.
- **`OldSettings`** are the config and recipes of the commit. A `config.ts` that has to be run is run in a folder of its own.
- **No checkout, no worktree.** Git writes the files with an index of its own, so the project's `HEAD` and index stay as they are.

## Differences

- The folder of an index ends in `.5` in place of `.4`: both versions may use the same project, and each removes the entries of the other.
- The index of a commit never has rows in `file_churn`, also with `churn.file`. No question asks a base for them.
