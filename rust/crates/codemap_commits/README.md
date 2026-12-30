# codemap_commits

Other commits than the one that is checked out: which files changed since then, and an index of what the project was there. Port of `git-changed.ts`, `commit-files.ts`, `base-cache.ts`, `base-files.ts`, `base-mirrors.ts`, and with `codemap_index` of `base-index.ts` and `index-copy.ts`.

```rust
let commit = merge_base(root, "origin/main")?;
let changed = changed_since(place, &commit, true)?;
let old = OldSettings::read(&location, &commit, &mut warn)?;
let base = Base { config: &config, commit: &commit, user: &old.user, with_all_files: false };
let BaseIndex { db, .. } = base.open()?;
```

- **`Base::open`** writes the files of the commit into `<state>/audit-cache/<entry>/files/`, indexes them there, and finds that index again the next time. The index and all else that codemap writes lies beside `files`, where no name in the commit can reach it. Files that aren't indexed are written empty: they only have to exist. `node_modules` are links into the project, so an import of a package leads to the same place on both sides.
- **A new base starts with a copy of the project's index** (`codemap_index::index_commit`), and only the files that differ are read again. If more differ than an update is worth, or if the index was made with other settings, all files are read. `Base::open_with` brings the index of the project up to date before.
- **Nothing is read or written through a link of the commit that leads out of the copy.** Git doesn't make the links. Codemap makes those that lead to something in the copy, after the files are written, and leaves out the others (`links.rs`). An import through one that is left out leads nowhere. A commit with a name like `..` or `.git` is refused, as Git would do.
- **A copy of the index is what was compared, or it is thrown away.** If another run writes to the index of the project meanwhile, it is compared and copied again (`codemap_db::copy`).
- **An index belongs to a commit and its settings.** Other settings, another folder in the repository or other installed packages make a new one. `tidy_cache` keeps the latest and what another process still builds.
- **What other versions and stopped runs left goes with the first command that writes to the state folder**, whether somebody asks for a base or not (`codemap_index::remove_old_bases`): it holds old texts of files. A folder whose index a program has open stays until a later command.
- **`OldSettings`** are the config and recipes of the commit. A `config.ts` that has to be run is run in a folder of its own.
- **No checkout, no worktree.** Git writes the files with an index of its own, so the project's `HEAD` and index stay as they are.

## Differences

- **A commit can't write or read outside of its copy.** If `.codemap` is a link to another folder in the base commit, `changes --base` of the TypeScript version replaces the `index.db` there.
- The folder of an index ends in `.6` in place of `.4`: both versions may use the same project, and each removes the entries of the other.
- The index of a commit never has rows in `file_churn`, also with `churn.file`. No question asks a base for them.
