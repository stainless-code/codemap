//! The first index of a worktree begins as a copy of the one of another
//! worktree, and has the same rows as one that is made from nothing.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

use codemap_db::rusqlite::Connection;
use codemap_index::{Line, Mode, Part, open_current, open_part, run_files, run_full, run_update};
use codemap_project::Config;
use codemap_project::config::Overrides;
use tempfile::TempDir;

use crate::{NEED, Random, assert_same, each_at_once, open, rows, variants};

const SETTINGS: &str = ".codemap/config.json";

struct Repository {
    main: PathBuf,
    /// For the worktrees, and for indexes to compare with.
    beside: PathBuf,
    _folder: TempDir,
}

fn config_at(root: &Path, state_dir: &Path) -> Config {
    // As every command does when it begins.
    drop(fs::create_dir_all(state_dir));
    Config::load(root, state_dir, None, &Overrides::default(), &mut |_| ()).unwrap()
}

fn config(root: &Path) -> Config {
    config_at(root, &root.join(".codemap"))
}

fn write(root: &Path, path: &str, text: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

pub(crate) fn git(folder: &Path, args: &[&str]) {
    let mut command = Command::new("git");
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("GIT_") {
            command.env_remove(name);
        }
    }
    let me = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    let output = command.current_dir(folder).args(me).args(args).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

impl Repository {
    fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let top = dunce::canonicalize(folder.path()).unwrap();
        let (main, beside) = (top.join("main"), top.join("beside"));
        fs::create_dir(&main).unwrap();
        fs::create_dir(&beside).unwrap();
        git(&main, &["init", "-q"]);
        write(&main, ".gitignore", "node_modules/\ndist/\n.codemap/\n");
        Self { main, beside, _folder: folder }
    }

    fn commit(&self, files: &[(&str, &str)]) {
        for (path, text) in files {
            write(&self.main, path, text);
        }
        git(&self.main, &["add", "-A"]);
        git(&self.main, &["commit", "-q", "--allow-empty", "-m", "change"]);
    }

    /// With one file, and an index.
    fn small() -> Self {
        let repository = Self::new();
        repository.commit(&[("a.ts", "export const a = 1;")]);
        run_full(&config(&repository.main), false, &mut |_| ()).unwrap();
        repository
    }

    fn worktree(&self, name: &str, commit: &str) -> PathBuf {
        let path = self.beside.join(name);
        git(&self.main, &["worktree", "add", "-q", "--detach", path.to_str().unwrap(), commit]);
        path
    }

    fn copied(&self) -> Vec<String> {
        vec![format!("Started from a copy of {}.", config(&self.main).database.display())]
    }

    fn not_copied(&self, reason: &str) -> Vec<String> {
        let from = config(&self.main).database;
        vec![format!(
            "Making a new index. The one in {} can't be copied: {reason}.",
            from.display()
        )]
    }

    /// Brings the index of a project up to date, and compares it with one made
    /// from nothing. Gives the notes.
    #[track_caller]
    fn update(&self, root: &Path) -> Vec<String> {
        let notes = notes_of_update(root);
        let state_dir = self.beside.join("state");
        if let Ok(settings) = fs::read_to_string(root.join(SETTINGS)) {
            write(&state_dir, "config.json", &settings);
        }
        let new = config_at(root, &state_dir);
        run_full(&new, false, &mut |_| ()).unwrap();
        let [is, should] = [config(root), new].map(|config| rows::read(&open(&config)));
        assert_same(&is, &should, &format!("{notes:?}"));
        notes
    }
}

/// Brings the index of a project up to date.
#[track_caller]
fn notes_of_update(root: &Path) -> Vec<String> {
    let mut notes = Vec::new();
    run_update(&config(root), false, &mut |line| {
        if let Line::Note(line) = line
            && !line.contains("Parse error")
        {
            notes.push(line);
        }
    })
    .unwrap();
    notes
}

fn change(config: &Config, sql: &str) {
    codemap_db::open(&config.database).unwrap().execute_batch(sql).unwrap();
}

fn symbols(root: &Path) -> String {
    let sql = "SELECT group_concat(name, ' ' ORDER BY name) FROM symbols";
    open(&config(root)).query_row(sql, [], |row| row.get(0)).unwrap()
}

#[test]
fn a_copy_follows_commits_and_edits() {
    each_at_once(0..4, |seed| {
        let mut random = Random(seed);
        let repository = Repository::new();
        let files: Vec<(String, Vec<String>)> = variants().into_iter().collect();
        for (path, texts) in &files {
            write(&repository.main, path, &texts[0]);
        }
        for _ in 0..3 {
            repository.commit(&[]);
        }
        for (path, text) in [
            ("node_modules/typescript/package.json", r#"{"bin":{"tsc":"t.js"}}"#),
            ("node_modules/@w/core/package.json", r#"{"name":"@w/core"}"#),
            ("packages/core/dist/index.js", ""),
        ] {
            write(&repository.main, path, text);
        }
        for turn in 0..3 {
            for is_committed in [true, false] {
                for _ in 0..3 {
                    let (path, texts) = &files[random.below(files.len())];
                    write(&repository.main, path, &texts[random.below(texts.len())]);
                }
                if is_committed {
                    repository.commit(&[]);
                }
            }
            write(&repository.main, "app/untracked.ts", "export { helper } from \"./late\";");
            run_update(&config(&repository.main), false, &mut |_| ()).unwrap();

            let commit = ["HEAD", "HEAD~1", "HEAD~2"][random.below(3)];
            let worktree = repository.worktree(&turn.to_string(), commit);
            let (path, texts) = &files[random.below(files.len())];
            write(&worktree, path, &texts[random.below(texts.len())]);
            let new = "import \"../dist/out.js\";\nexport * from \"@w/core\";";
            write(&worktree, "app/new.ts", new);
            write(&worktree, "dist/out.js", "");
            // From the one with the nearest commit, which can be another worktree.
            let notes = repository.update(&worktree);
            assert!(notes[0].starts_with("Started from a copy of "), "{seed} {turn}: {notes:?}");
        }
    });
}

#[test]
fn a_copy_takes_nothing_that_was_recorded_or_chosen() {
    let repository = Repository::small();
    let main = config(&repository.main);
    change(
        &main,
        "INSERT INTO coverage VALUES ('a.ts', 'a', 1, 50, 1, 2);
         INSERT INTO meta VALUES ('coverage_last_ingested_at', '2026-01-01');
         INSERT INTO recipe_recency VALUES ('fan-in', 1, 1);",
    );
    let before = fs::read(&main.database).unwrap();
    let worktree = repository.worktree("one", "HEAD");
    assert_eq!(repository.update(&worktree), repository.copied());
    assert_eq!(fs::read(&main.database).unwrap(), before);
    // Now that there is an index, nobody looks at the others.
    assert_eq!(repository.update(&worktree), Vec::<String>::new());
}

#[test]
fn a_file_differs_that_has_the_same_time() {
    let repository = Repository::small();
    let worktree = repository.worktree("one", "HEAD");
    write(&repository.main, "a.ts", "export const b = 1;");
    let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    for root in [&repository.main, &worktree] {
        let file = fs::File::options().write(true).open(root.join("a.ts")).unwrap();
        file.set_modified(time).unwrap();
    }
    run_update(&config(&repository.main), false, &mut |_| ()).unwrap();
    assert_eq!(symbols(&repository.main), "b");
    assert_eq!(repository.update(&worktree), repository.copied());
    assert_eq!(symbols(&worktree), "a");
}

#[test]
fn the_nearest_commit_is_copied() {
    let repository = Repository::small();
    let commit_files = |text: &str, count: usize| {
        for index in 0..count {
            write(&repository.main, &format!("many/{index}.ts"), text);
        }
        repository.commit(&[]);
    };
    commit_files("export const one = 1;", 9);
    commit_files("export const two = 2;", 5);
    commit_files("export const three = 3;", 1);
    let near = repository.worktree("near", "HEAD~1");
    let new = repository.worktree("new", "HEAD");
    git(&repository.main, &["switch", "-q", "--detach", "HEAD~2"]);
    for source in [&repository.main, &near] {
        run_full(&config(source), false, &mut |_| ()).unwrap();
    }
    let from = format!("Started from a copy of {}.", config(&near).database.display());
    assert_eq!(repository.update(&new), [from]);
}

#[test]
fn an_index_of_a_few_files_is_replaced_by_a_copy() {
    let repository = Repository::small();
    let worktree = repository.worktree("one", "HEAD");
    run_files(&config(&worktree), &["a.ts".to_owned()], &mut |_| ()).unwrap();
    assert_eq!(repository.update(&worktree), repository.copied());

    // It keeps what somebody saved there, and gets nothing that was saved in the other.
    let saved = [
        ("coverage", "INSERT INTO coverage VALUES ('a.ts', 'a', 1, 50, 1, 2)"),
        ("recipe_recency", "INSERT INTO recipe_recency VALUES ('fan-out', 2, 2)"),
        (
            "query_baselines",
            "INSERT INTO query_baselines VALUES ('mine', NULL, '', '[]', 0, NULL, 1)",
        ),
    ];
    change(&config(&repository.main), "INSERT INTO recipe_recency VALUES ('fan-in', 1, 1)");
    for (table, insert) in saved {
        let worktree = repository.worktree(table, "HEAD");
        run_files(&config(&worktree), &["a.ts".to_owned()], &mut |_| ()).unwrap();
        change(&config(&worktree), insert);
        assert_eq!(notes_of_update(&worktree), repository.copied(), "{table}");
        let db = open(&config(&worktree));
        let count = |table: &str| -> i64 {
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0)).unwrap()
        };
        let counts = saved.map(|(other, _)| (other, count(other)));
        assert_eq!(counts, saved.map(|(other, _)| (other, i64::from(other == table))));
    }
}

/// It says so, whichever way the new index is made.
#[test]
fn what_an_older_version_saved_does_not_fit() {
    let repository = Repository::small();
    let worktree = repository.worktree("one", "HEAD");
    run_files(&config(&worktree), &["a.ts".to_owned()], &mut |_| ()).unwrap();
    change(
        &config(&worktree),
        "DROP TABLE recipe_recency; CREATE TABLE recipe_recency (recipe_id TEXT);
         INSERT INTO recipe_recency VALUES ('fan-in');
         UPDATE meta SET value = '45' WHERE key = 'schema_version'",
    );
    let reason = "what is saved in recipe_recency doesn't fit into the copy";
    let notes = notes_of_update(&worktree);
    assert_eq!(notes[..1], repository.not_copied(reason));
    assert!(notes[1].ends_with("can't read what it had saved in recipe_recency."), "{notes:?}");
}

#[test]
fn a_question_copies_the_whole_index() {
    let repository = Repository::small();
    let worktree = repository.worktree("one", "HEAD");
    write(&worktree, "a.ts", "export const other = 1;");
    let choose = || -> Result<Option<Part>, _> { panic!("a copy has all files") };
    let opened = open_part(&config(&worktree), &NEED, &choose, &mut |_| ()).unwrap();
    assert_eq!(opened.freshness.unwrap().auto_indexed.unwrap().mode, Mode::Incremental);
    assert_eq!(symbols(&worktree), "other");
    assert!(open_current(&config(&worktree), &NEED, &mut |_| ()).unwrap().freshness.is_none());
}

#[test]
fn the_project_is_in_a_subfolder() {
    let repository = Repository::new();
    repository.commit(&[("packages/app/a.ts", "export const a = 1;"), ("b.ts", "")]);
    let main = config(&repository.main.join("packages").join("app"));
    run_full(&main, false, &mut |_| ()).unwrap();
    let worktree = repository.worktree("one", "HEAD").join("packages").join("app");
    let copied = format!("Started from a copy of {}.", main.database.display());
    assert_eq!(repository.update(&worktree), [copied]);
}

#[test]
fn an_index_that_does_not_fit_is_not_copied() {
    for (reason, sql) in [
        (
            "another version of codemap made it",
            "UPDATE meta SET value = '1' WHERE key = 'schema_version'",
        ),
        ("it is not complete", "UPDATE meta SET value = 'partial' WHERE key = 'index_coverage'"),
        (
            "Git can't compare its commit with this one",
            "UPDATE meta SET value = '1111111111111111111111111111111111111111'
             WHERE key = 'last_indexed_commit'",
        ),
        (
            "it was made with other settings",
            "UPDATE meta SET value = 'others' WHERE key = 'clones_settings'",
        ),
    ] {
        let repository = Repository::small();
        change(&config(&repository.main), sql);
        let worktree = repository.worktree("one", "HEAD");
        assert_eq!(repository.update(&worktree), repository.not_copied(reason));
    }
}

#[test]
fn an_index_with_a_setting_of_its_own_is_not_copied() {
    let repository = Repository::small();
    write(&repository.main, SETTINGS, r#"{ "excludeDirNames": ["hide"] }"#);
    run_update(&config(&repository.main), false, &mut |_| ()).unwrap();
    let worktree = repository.worktree("one", "HEAD");
    let reason = "it was made with other settings";
    assert_eq!(repository.update(&worktree), repository.not_copied(reason));
}

#[test]
fn an_index_with_too_many_other_files_is_not_copied() {
    let repository = Repository::new();
    let commit_files = |text: &str, count: usize| {
        for index in 0..count {
            write(&repository.main, &format!("many/{index}.ts"), text);
        }
        repository.commit(&[]);
    };
    commit_files("export const one = 1;", 90);
    commit_files("export const two = 2;", 60);
    run_full(&config(&repository.main), false, &mut |_| ()).unwrap();
    let worktree = repository.worktree("one", "HEAD~1");
    let reason = "60 files differ, so a new index is faster";
    assert_eq!(repository.update(&worktree), repository.not_copied(reason));
}

#[test]
fn a_damaged_or_locked_index_is_not_copied() {
    let repository = Repository::small();
    let main = config(&repository.main).database;
    let holder = Connection::open(&main).unwrap();
    holder
        .execute_batch(
            "PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;",
        )
        .unwrap();
    let notes = repository.update(&repository.worktree("one", "HEAD"));
    assert!(notes[0].contains("can't be copied: SQLite database is locked"), "{notes:?}");
    drop(holder);

    fs::write(&main, "not a database".repeat(1000)).unwrap();
    git(&repository.main, &["worktree", "remove", "--force", "../beside/one"]);
    let notes = repository.update(&repository.worktree("two", "HEAD"));
    assert_eq!(notes, repository.not_copied("file is not a database"));
}

/// The damage shows only in the copy, when the update reads it.
#[test]
fn a_copy_that_turns_out_to_be_damaged_is_given_up() {
    let repository = Repository::small();
    let main = config(&repository.main).database;
    let db = Connection::open(&main).unwrap();
    let sql = "SELECT (rootpage - 1) * 4096 FROM sqlite_schema WHERE name = 'symbols'";
    let start: i64 = db.query_row(sql, [], |row| row.get(0)).unwrap();
    let start = usize::try_from(start).unwrap();
    db.close().unwrap();
    let mut bytes = fs::read(&main).unwrap();
    bytes[start..start + 4096].fill(0);
    fs::write(&main, bytes).unwrap();
    let worktree = repository.worktree("one", "HEAD");
    fs::write(worktree.join("a.ts"), "export const other = 1;\n").unwrap();
    let notes = repository.update(&worktree);
    assert_eq!(notes.last().unwrap(), "The copy is damaged, so codemap makes a new index.");
}

#[test]
fn an_index_is_copied_while_it_is_written() {
    let repository = Repository::small();
    let writer = codemap_db::open(&config(&repository.main).database).unwrap();
    writer
        .execute_batch(
            "PRAGMA wal_autocheckpoint = 0;
             UPDATE files SET is_barrel = is_barrel;
             BEGIN IMMEDIATE;
             DELETE FROM files;",
        )
        .unwrap();
    let worktree = repository.worktree("one", "HEAD");
    assert_eq!(repository.update(&worktree), repository.copied());
    writer.execute_batch("ROLLBACK").unwrap();
}

#[cfg(unix)]
#[test]
fn a_link_out_of_the_other_worktree_is_not_followed() {
    use std::os::unix::fs::symlink;

    let repository = Repository::small();
    let state = repository.main.join(".codemap");
    let elsewhere = repository.beside.join("elsewhere");
    let index = state.join("index.db");
    let assert_not_copied = |name: &str| {
        let worktree = repository.worktree(name, "HEAD");
        assert_eq!(repository.update(&worktree), Vec::<String>::new(), "{name}");
        git(&repository.main, &["worktree", "remove", "--force", worktree.to_str().unwrap()]);
    };
    fs::rename(&state, &elsewhere).unwrap();
    symlink(&elsewhere, &state).unwrap();
    assert_not_copied("the-folder");
    fs::remove_file(&state).unwrap();
    fs::create_dir(&state).unwrap();
    symlink(elsewhere.join("index.db"), &index).unwrap();
    assert_not_copied("the-index");
    fs::remove_file(&index).unwrap();
    fs::copy(elsewhere.join("index.db"), &index).unwrap();
    fs::write(elsewhere.join("log"), "").unwrap();
    symlink(elsewhere.join("log"), state.join("index.db-wal")).unwrap();
    assert_not_copied("the-log");
}

/// It keeps what was recorded, because it is the same project.
#[test]
fn a_project_is_moved_or_copied_with_its_index() {
    fn copy(from: &Path, to: &Path) {
        fs::create_dir(to).unwrap();
        for entry in fs::read_dir(from).unwrap().flatten() {
            let to = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy(&entry.path(), &to);
            } else {
                fs::copy(entry.path(), to).unwrap();
            }
        }
    }
    for put in [copy, |from: &Path, to: &Path| fs::rename(from, to).unwrap()] {
        let repository = Repository::new();
        repository.commit(&[("a.ts", "import \"./dist/out.js\";")]);
        write(&repository.main, "dist/out.js", "");
        run_full(&config(&repository.main), false, &mut |_| ()).unwrap();
        change(&config(&repository.main), "INSERT INTO recipe_recency VALUES ('fan-in', 1, 1)");
        let folder = repository.beside.join("elsewhere");
        put(&repository.main, &folder);
        fs::remove_dir_all(folder.join("dist")).unwrap();

        assert_eq!(notes_of_update(&folder), Vec::<String>::new());

        let db = open(&config(&folder));
        let count = |sql: &str| db.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT count(*) FROM recipe_recency"), 1);
        assert_eq!(count("SELECT count(resolved_path) FROM imports"), 0);
    }
}

#[test]
fn a_moved_project_is_read_as_a_whole_although_a_file_is_named() {
    let repository = Repository::new();
    repository.commit(&[("a.ts", "export const a = 1;"), ("b.ts", "export const b = 1;")]);
    run_full(&config(&repository.main), false, &mut |_| ()).unwrap();
    let moved = repository.beside.join("moved");
    fs::rename(&repository.main, &moved).unwrap();
    write(&moved, "b.ts", "export const c = 1;");
    run_files(&config(&moved), &["a.ts".to_owned()], &mut |_| ()).unwrap();
    assert_eq!(symbols(&moved), "a c");
}

/// Some clones leave out the contents of old files, so nobody can count lines.
#[test]
fn a_file_without_old_contents_ends_the_count_of_lines_for_all() {
    let repository = Repository::new();
    repository.commit(&[("a.ts", "export const a = 1;\n"), ("b.ts", "export const b = 1;\n")]);
    let source = format!("file://{}", repository.main.display());
    let clone = repository.beside.join("clone");
    let into = clone.to_str().unwrap();
    git(&repository.main, &["config", "uploadpack.allowFilter", "true"]);
    git(&repository.main, &["clone", "-q", &source, into]);
    write(&clone, SETTINGS, r#"{"churn":{"lines":true}}"#);
    run_full(&config(&clone), false, &mut |_| ()).unwrap();
    let lines = "SELECT count(lines_added) FROM file_churn";
    let count = || open(&config(&clone)).query_row(lines, [], |row| row.get::<_, i64>(0)).unwrap();
    assert_eq!(count(), 2);

    repository.commit(&[("b.ts", "export const b = 2;\n")]);
    repository.commit(&[("b.ts", "export const b = 3;\n")]);
    git(&clone, &["fetch", "-q", "--filter=blob:none", "origin"]);
    git(&clone, &["merge", "-q", "FETCH_HEAD"]);
    git(&clone, &["remote", "remove", "origin"]);
    repository.update(&clone);
    assert_eq!(count(), 0);
}
