# codemap_commits

Other commits than the one that is checked out: which files changed since then, and an index of what the project was there. Port of `git-changed.ts`, `commit-files.ts`, `base-cache.ts`, `base-files.ts`, `base-mirrors.ts`, and with `codemap_index` of `base-index.ts` and `index-copy.ts`.

```rust
let commit = merge_base(root, "origin/main")?;
let changed = changed_since(place, &commit, true)?;
let old = OldSettings::read(&location, &commit, &mut warn)?;
let base = Base { config: &config, commit: &commit, user: &old.user, with_all_files: false };
let BaseIndex { db, .. } = base.open()?;
```

- **`Base::open`** indexes the commit in `<state>/audit-cache/<entry>/`, and finds that index again the next time. The files of the commit are in `files/`. The index and all else that codemap writes lies beside it, where no name in the commit can reach it. `node_modules` are links into the project, so an import of a package leads to the same place on both sides.
- **A new base starts with a copy of the project's index** (`Start` in `codemap_index`), and only what differs is done again. Its time grows with the change, not with the project:
  - _What differs_ comes from Git: the diff between the two commits, files with edits, files that Git was told not to look at, and those that the disk has in another form than the index knows. So an edit that somebody took back can't stay in a base.
  - _A file that Git calls the same counts as in the project,_ also if the disk has it with other line ends, or downloaded by git-lfs.
  - _Only these files are written:_ those that differ, manifests, tsconfigs with all that they extend, and what a link leads to. The resolver takes the others from the list of the commit (`Unwritten` in `codemap_disk`). `changes` fetches the text of one from Git when it compares it (`BaseIndex::write_files`).
  - _Imports of the other files stay as they are,_ unless a file came or went near them, or something that Git ignores had a say in where they lead. If a manifest or tsconfig counts differently, all are resolved again.
- **All files are written and read** where that start isn't possible: without an index of the project, with one made with other settings, if more differs than an update is worth, or if the disk takes two names of the commit for one. Then files that aren't indexed are written empty: they only have to exist.
- **Nothing is read or written through a link of the commit that leads out of the copy.** Git doesn't make the links. Codemap makes those that lead to something in the copy, after the files are written, and leaves out the others (`links.rs`). An import through one that is left out leads nowhere. A commit with a name like `..` or `.git` is refused, as Git would do.
- **A copy of the index is what was compared, or it is thrown away.** If another run writes to the index of the project meanwhile, it is compared and copied again (`codemap_db::copy`).
- **An index belongs to a commit and its settings.** Other settings, another folder in the repository or other installed packages make a new one. `tidy_cache` keeps the latest and what another process still builds.
- **What other versions and stopped runs left goes with the first command that writes to the state folder**, whether somebody asks for a base or not (`codemap_index::remove_old_bases`): it holds old texts of files. A folder whose index a program has open stays until a later command.
- **A damaged index is made again,** without a word, because nobody saves anything in it. SQLite notices on the first read that a file is cut off. If it meets a hole on the way, that one answer fails, and the entry goes for the next one (`codemap_index::replace_if_damaged`).
- **`OldSettings`** are the config and recipes of the commit. See below for a `config.ts`.
- **No checkout, no worktree.** Git writes the files with an index of its own, so the project's `HEAD` and index stay as they are.

## Which `config.ts` is run

Most configs hold plain values, and codemap reads those from the text. Only a config that computes something has to be run.

| Question                 | Config of the base commit | Config of the working tree |
| ------------------------ | ------------------------- | -------------------------- |
| `changes`, `gate --base` | run if it has to be       | never run                  |
| `query --base`           | run if it has to be       | run if it has to be        |
| all others               | –                         | run if it has to be        |

- **Why the base may run:** it is what the reviewer already trusts, usually the main branch. Whoever names a base trusts its config.
- **Why the change never runs:** `changes` and `gate --base` are asked about code that nobody has looked at yet. If its config can't be read from the text, the answer says so, and the config of the base counts, or the one that a server has loaded.
- **The copy is no sandbox.** The config of a base runs in a temporary copy of its commit, so that it imports the files of that commit and no installed package. It has all rights of the user and can write anywhere.

## Differences

- **`--changed-since` and `--base` say what helps:** `git fetch --unshallow` in a shallow clone, and `origin/main` if there is no `main`.
- **A commit can't write or read outside of its copy.** If `.codemap` is a link to another folder in the base commit, `changes --base` of the TypeScript version replaces the `index.db` there.
- The folder of an index ends in `.6` in place of `.4`: both versions may use the same project, and each removes the entries of the other.
- The index of a commit never has rows in `file_churn`, also with `churn.file`. No question asks a base for them.
