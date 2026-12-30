//! The index of a commit that starts with a copy of the index of the project has
//! the same rows as one that is made from nothing.

use std::collections::BTreeMap;
use std::fs;
use std::thread;

use codemap_commits::BaseIndex;
use codemap_index::{run_files, run_update};

use crate::base::Project;
use crate::repository::{CODE, Repository};
use crate::rows::{self, Rows};

const IGNORED: (&str, &str) = (".gitignore", "node_modules/\ndist/\n.codemap/\n");
/// The time in the index of the project, which a copy has too.
const MARK: i64 = 1;

/// Small files, each with the texts that it switches between.
fn variants() -> BTreeMap<String, Vec<String>> {
    let texts = include_str!("../../../codemap_index/tests/updates/workspace.json");
    serde_json::from_str(texts).unwrap()
}

impl Project {
    fn index(&self) {
        run_update(&self.config, false, &mut |_| ()).unwrap();
        self.edit_index("UPDATE files SET indexed_at = 1");
    }

    fn edit_index(&self, sql: &str) {
        codemap_db::open(&self.config.database).unwrap().execute_batch(sql).unwrap();
    }

    fn new_base(&self, commit: &str) -> BaseIndex {
        if self.cache().exists() {
            fs::remove_dir_all(self.cache()).unwrap();
        }
        self.open(commit)
    }

    /// Checks the rows, and says whether they come from a copy.
    #[track_caller]
    fn compare(&self, commit: &str, after: &str) -> bool {
        let read = |base: BaseIndex| {
            let marked = "SELECT EXISTS (SELECT 1 FROM files WHERE indexed_at = ?)";
            let is_copy: bool = base.db.query_row(marked, [MARK], |row| row.get(0)).unwrap();
            let mut rows = rows::read(&base.db);
            // It has paths of the folder in which the index was made.
            rows.get_mut("meta").unwrap().retain(|row| !row.contains("tsconfig_files"));
            (rows, is_copy)
        };
        let (found, is_copy) = read(self.new_base(commit));
        let aside = self.config.database.with_extension("aside");
        fs::rename(&self.config.database, &aside).unwrap();
        let (wanted, is_new_a_copy) = read(self.new_base(commit));
        fs::rename(&aside, &self.config.database).unwrap();
        assert!(!is_new_a_copy);
        assert_same(&found, &wanted, after);
        is_copy
    }
}

#[track_caller]
fn assert_same(found: &Rows, wanted: &Rows, after: &str) {
    for (table, wanted) in wanted {
        let found = &found[table];
        let more: Vec<_> = found.iter().filter(|row| !wanted.contains(row)).take(3).collect();
        let less: Vec<_> = wanted.iter().filter(|row| !found.contains(row)).take(3).collect();
        assert!(found == wanted, "{after}: {table} has {more:#?}, and lacks {less:#?}");
    }
}

/// Each file with one of its texts. `turn` decides which.
fn texts_at(turn: usize) -> Vec<(String, String)> {
    let texts = variants().into_iter().enumerate();
    texts
        .map(|(at, (path, texts))| {
            let which = (turn * (at + 3) + turn / 2) % texts.len();
            (path, texts[which].clone())
        })
        .collect()
}

#[test]
fn a_copy_has_the_rows_of_a_new_index() {
    let repository = Repository::new(&[IGNORED]);
    let write = |files: &[(String, String)]| {
        let files: Vec<_> = files.iter().map(|(path, text)| (path, text.as_str())).collect();
        repository.write(&files);
    };
    repository.write(&[
        ("node_modules/typescript/package.json", r#"{ "bin": { "tsc": "t.js" } }"#),
        ("dist/out.js", ""),
    ]);
    let project = repository.project("", "{}");
    let mut commits = Vec::new();
    for turn in 0..9 {
        write(&texts_at(turn));
        let gone = &texts_at(turn)[turn * 2].0;
        fs::remove_file(repository.top.join(gone)).unwrap();
        commits.push(repository.commit());
        // The project has edits and new files that no commit has.
        write(&texts_at(turn + 20)[..2 + turn]);
        repository.write(&[("app/untracked.ts", "export { helper } from \"./late\";")]);
        project.index();
        let base = &commits[turn / 2];
        assert!(project.compare(base, &format!("turn {turn}")), "turn {turn} isn't a copy");
    }
}

#[test]
fn nothing_of_the_project_itself_is_in_a_copy() {
    let files = [IGNORED, ("a.ts", "export const a = 1;"), ("b.ts", CODE), ("same.ts", "1;")];
    let repository = Repository::new(&files);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    fs::remove_file(repository.top.join("b.ts")).unwrap();
    repository.write(&[("a.ts", "export const other = 1;"), ("new.ts", "import \"./a\";")]);
    let project = repository.project("", "{}");
    project.index();
    project.edit_index(
        "INSERT INTO coverage VALUES ('a.ts', 'a', 1, 50, 1, 2);
         INSERT INTO recipe_recency VALUES ('fan-in', 1, 1);
         INSERT INTO meta VALUES ('coverage_last_ingested_at', '1');",
    );
    let before = fs::read(&project.config.database).unwrap();
    assert!(project.compare(&commit, "own records"));
    assert_eq!(fs::read(&project.config.database).unwrap(), before);
}

/// The project is edited and indexed all the time, and none of that may be in an
/// index of the commit.
#[test]
fn what_is_indexed_meanwhile_is_not_in_a_copy() {
    const BASES: usize = 12;
    let names: Vec<String> = (0..150).map(|n| format!("src/f{n}.ts")).collect();
    let files: Vec<(&str, &str)> = names.iter().map(|name| (&**name, CODE)).collect();
    let repository = Repository::new(&files);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let project = repository.project("", "{}");
    project.index();
    let count = || -> i64 {
        let sql = "SELECT count(*) FROM symbols WHERE name LIKE 'leaked%'";
        project.new_base(&commit).db.query_row(sql, [], |row| row.get(0)).unwrap()
    };
    let leaked: Vec<i64> = thread::scope(|scope| {
        let bases = scope.spawn(|| (0..BASES).map(|_| count()).collect());
        for (turn, name) in names.iter().cycle().enumerate() {
            if bases.is_finished() {
                break;
            }
            repository.write(&[(name, &format!("export function leaked{turn}() {{}}\n"))]);
            run_files(&project.config, std::slice::from_ref(name), &mut |_| ()).unwrap();
        }
        bases.join().unwrap()
    });
    assert_eq!(leaked, [0; BASES]);
}

#[test]
fn packages_that_were_installed_since_then_count() {
    let files =
        [IGNORED, ("a.ts", "import \"./dist/out.js\";\nimport \"lib\";\nimport \"later\";")];
    let repository = Repository::new(&files);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let package = |main: &str| format!(r#"{{ "name": "lib", "main": "{main}" }}"#);
    repository.write(&[
        ("dist/out.js", ""),
        ("node_modules/lib/package.json", &package("old.js")),
        ("node_modules/lib/old.js", ""),
        ("node_modules/lib/new.js", ""),
    ]);
    let project = repository.project("", "{}");
    project.index();
    repository.write(&[
        ("node_modules/lib/package.json", &*package("new.js")),
        ("node_modules/later/index.js", ""),
    ]);
    assert!(project.compare(&commit, "installed packages"));
    let base = project.open(&commit);
    let mut targets = base.db.prepare("SELECT resolved_path FROM imports ORDER BY source").unwrap();
    let targets: Vec<Option<String>> =
        targets.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
    let [out, later, lib] = targets.as_slice() else { panic!("{targets:?}") };
    assert_eq!(out.as_deref(), None);
    assert_eq!(later.as_deref(), Some("node_modules/later/index.js"));
    assert_eq!(lib.as_deref(), Some("node_modules/lib/new.js"));
}

#[test]
fn a_project_in_a_folder_is_copied_too() {
    let tsconfig = r#"{ "extends": "../../tsconfig.base.json" }"#;
    let paths = r#"{ "compilerOptions": { "paths": { "@/*": ["./packages/app/src/*"] } } }"#;
    let repository = Repository::new(&[
        IGNORED,
        ("tsconfig.base.json", "{}"),
        ("packages/app/tsconfig.json", tsconfig),
        ("packages/app/src/use.ts", "import { a } from \"@/a\";\nvoid a;"),
        ("packages/app/src/a.ts", "export const a = 1;"),
    ]);
    let without_paths = repository.git(&["rev-parse", "HEAD"]);
    repository.write(&[("tsconfig.base.json", paths)]);
    let with_paths = repository.commit();
    repository.write(&[("packages/app/src/a.ts", "export const a = 2;")]);
    let project = repository.project("packages/app", "{}");
    project.index();
    let edges = |commit: &str| {
        assert!(project.compare(commit, commit));
        rows::read(&project.open(commit).db)["dependencies"].len()
    };
    assert_eq!(edges(&with_paths), 1);
    assert_eq!(edges(&without_paths), 0);
}

#[test]
fn an_index_that_does_not_fit_is_not_copied() {
    let repository = Repository::new(&[IGNORED, ("a.ts", CODE)]);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let project = repository.project("", "{}");
    for sql in [
        "UPDATE meta SET value = '1' WHERE key = 'schema_version'",
        "UPDATE meta SET value = 'partial' WHERE key = 'index_coverage'",
    ] {
        drop(fs::remove_dir_all(&project.config.state_dir));
        project.index();
        project.edit_index(sql);
        assert!(!project.compare(&commit, sql), "{sql}");
    }
    project.index();
    let other = repository.project("", r#"{ "excludeDirNames": ["hide"] }"#);
    assert!(!other.compare(&commit, "other settings"));
}

#[test]
fn a_new_index_is_made_where_that_is_faster() {
    let files = |text: &str, count: usize| -> Vec<(String, String)> {
        let file = |at| (format!("many/{at}.ts"), format!("export const {text}{at} = 1;"));
        (0..count).map(file).collect()
    };
    let repository = Repository::new(&[IGNORED]);
    let write = |files: &[(String, String)]| {
        let files: Vec<_> = files.iter().map(|(path, text)| (path, text.as_str())).collect();
        repository.write(&files);
        repository.commit()
    };
    write(&files("a", 100));
    let far = write(&files("b", 60));
    let near = write(&files("c", 60));
    write(&files("d", 1));
    let project = repository.project("", "{}");
    project.index();
    assert!(!project.compare(&far, "many changes"));
    assert!(project.compare(&near, "one change"));
}
