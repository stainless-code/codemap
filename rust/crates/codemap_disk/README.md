# codemap_disk

The one door to the disk for everything that decides whether an index is up to date, and where an import leads. It can note what goes through it, so that somebody can compare it later.

```rust
let clock = Clock::read(&file_of_ours)?;
let (state, notes) = noting(|| look_at_the_project());
let remembered = Remembered::of(notes, clock); // `None`: nobody can be sure
// Later:
if remembered.is_same() { /* the look would find the same */ }
```

Without `noting`, the functions are those of `std::fs`.

## What is there

`kind` says what is at a path, `names` which names a folder has, and `entries` the kind of each. Everybody asks these, also `oxc-resolver` (`door.rs` in `codemap_modules`) and the spelling on a disk that ignores case. So a file can count as there without being on the disk: `beside` takes a list of such files for one look on this thread (`Unwritten`), as an index of another commit does. Another thread that helps has to be told: `map` and `both` do that, any other takes `unwritten_here` along. Whoever reads one gets what the list says is in it. `metadata` and `read_dir` only know the disk.

## What will be there

`Planned` is the disk as it will be after a move that nobody has made yet. Inside `planned.look(|| …)`, all of these functions answer for it, on this thread and those of `map` and `both`: a moved file is at its new place and no longer at the old one, a new folder has its names, an emptied one is gone, and a link into an emptied folder leads nowhere. So the resolver can say where an import will lead before a file is written. `read_dir` is the exception, because it gives a type of `std`: whoever should know about a move asks `entries`. A look is for one of the two, `Planned` or `Unwritten`, never for both at once.

```rust
let planned = Arc::new(Planned::new(&[(old_path, new_path)], &emptied_folders));
planned.look(|| is_file(&new_path)); // true, and the disk is as before
```

## What it compares

For each path that somebody asked for, also if nothing was there: the disk, the number of the file, its size, and the times of the last change of its content and of its settings (`ctime`). Behind a link, the same for what it leads to. A folder has another time as soon as a name in it comes, goes or changes. That counts only if somebody has read its names: of a folder that was only asked for its kind or its real path, such as `/tmp` above a project, only the disk and the number count. `lstat` for all of it, on up to 4 threads, takes 7 ms for 9,000 paths and 34 ms for 47,000 (Mac Studio, December 2026), and no other program has to start. It is the cheapest way there: `getattrlistbulk`, and names relative to an open folder, took two to three times as long and twice the processor, because each folder has to be opened and holds only five files.

`ctime` is what catches a program that sets the old time again, and a change through another name of the same file.

`Remembered::to_bytes` is the same for a file. The newest files are compared first, because people edit the same ones again and again.

## When it is sure

Two changes in a row can have the same time: on ext4 the clock only moves every 4 ms. So `Clock::read` writes a small file right before the look, and only what is **older** than that file counts. Then whatever changes later has another time, however slow the clock is, and nothing has changed while somebody was looking. Right after an edit nobody can be sure, so the next question looks once more.

It is the clock of the disk, not ours: one on a network has its own. What is on another disk than that file has to be two minutes older. So in the first two minutes of a new container a server is never sure, because `/etc` is new there, and each question looks. A time in the future is never sure, and `doubt()` says that a look depended on something else.

`/dev/null` counts as an empty file that never changes, also behind a link. CI jobs and sandboxes set `GIT_CONFIG_GLOBAL=/dev/null`, and its times change whenever any program writes to it. Another device is never sure. Windows has no state for it, only names: `is_null_on_windows`.

What was missing for the look and still is counts as well. If something came or went during the look, nobody is sure. Git reads while nobody here looks, so for a missing file that only Git reads, `git_rules.rs` names the nearest folder that exists (`stays_still`): if a name came or went in it during the look, nobody is sure. Later, only the file counts, because in a home folder names come and go all day.

## Nobody looks past it

`tests/door.rs` fails if somebody does, in the crates that take part in the look. Another thread has to note for itself, so whoever needs some takes `map` or `both` (`threads.rs`), and the same test refuses every other thread there. Git reads the disk by itself, so `git_rules.rs` and `folders.rs` in `codemap_project` name what it goes by.
