//! The index of a commit that starts with a copy of the index of the project has
//! the same rows as one that is made from nothing.

use std::collections::BTreeMap;
use std::fs;
use std::thread;

use codemap_commits::BaseIndex;
use codemap_index::{run_files, run_update};

use crate::base::Project;
use crate::link::link;
use crate::repository::{CODE, Repository};
use crate::rows::{self, Rows};

const IGNORED: (&str, &str) = (".gitignore", "node_modules/\ndist/\n.codemap/\n");
/// The time in the index of the project, which a copy has too.
const MARK: i64 = 1;

/// Small files, each with the texts that it switches between.
type Variants = BTreeMap<String, Vec<String>>;

impl Project {
    fn index(&self) {
        fs::create_dir_all(&self.config.state_dir).unwrap();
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

    /// The rows of an index that starts with the one of the project, and of one
    /// that is made from nothing. Each with whether it comes from a copy.
    fn copied_and_new(&self, commit: &str) -> [(Rows, bool); 2] {
        let read = |base: BaseIndex| {
            let marked = "SELECT EXISTS (SELECT 1 FROM files WHERE indexed_at = ?)";
            let is_copy: bool = base.db.query_row(marked, [MARK], |row| row.get(0)).unwrap();
            let mut rows = rows::read(&base.db);
            // It has paths of the folder in which the index was made.
            rows.get_mut("meta").unwrap().retain(|row| !row.contains("tsconfig_files"));
            (rows, is_copy)
        };
        let copied = read(self.new_base(commit));
        let aside = self.config.database.with_extension("aside");
        fs::rename(&self.config.database, &aside).unwrap();
        let new = read(self.new_base(commit));
        fs::rename(&aside, &self.config.database).unwrap();
        [copied, new]
    }

    /// Checks the rows, and says whether they come from a copy.
    #[track_caller]
    fn compare(&self, commit: &str, after: &str) -> bool {
        let [(found, is_copy), (wanted, is_new_a_copy)] = self.copied_and_new(commit);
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
fn texts_at(variants: &Variants, turn: usize) -> Vec<(&str, &str)> {
    let texts = variants.iter().enumerate();
    texts
        .map(|(at, (path, texts))| (&**path, &*texts[(turn * (at + 3) + turn / 2) % texts.len()]))
        .collect()
}

/// Takes commits of a project whose files change all the time. It also has edits
/// and new files that no commit has.
fn compare_turns(variants: &str, settings: &str, beside: &[(&str, &str)], new: (&str, &str)) {
    let variants: Variants = serde_json::from_str(variants).unwrap();
    let repository = Repository::new(&[IGNORED]);
    repository.write(beside);
    let project = repository.project("", settings);
    let mut commits = Vec::new();
    for turn in 0..9 {
        let texts = texts_at(&variants, turn);
        repository.write(&texts);
        fs::remove_file(repository.top.join(texts[turn * 2].0)).unwrap();
        commits.push(repository.commit());
        repository.write(&texts_at(&variants, turn + 20)[..2 + turn]);
        repository.write(&[new]);
        project.index();
        let base = &commits[turn / 2];
        assert!(project.compare(base, &format!("turn {turn}")), "turn {turn} isn't a copy");
    }
}

#[test]
fn a_copy_has_the_rows_of_a_new_index() {
    let variants = include_str!("../../../codemap_index/tests/updates/workspace.json");
    let beside = [
        ("node_modules/typescript/package.json", r#"{ "bin": { "tsc": "t.js" } }"#),
        ("dist/out.js", ""),
    ];
    let new = ("app/untracked.ts", "export { helper } from \"./late\";");
    compare_turns(variants, "{}", &beside, new);
}

#[test]
fn a_copy_in_python_has_the_rows_of_a_new_index() {
    let variants = include_str!("../../../codemap_index/tests/updates/python.json");
    let beside = [("dist/money.py", "def total(x): pass\n"), ("shop/dist/__init__.py", "")];
    let new = ("shop/untracked.py", "from . import price, cart\nprice.total(1)\n");
    compare_turns(variants, r#"{ "python": true }"#, &beside, new);
}

/// No file that names them changes, and nobody writes those for the commit.
#[test]
fn what_decides_about_imports_of_python_is_the_one_of_the_commit() {
    const PYPROJECT: &str = "[tool.setuptools.packages.find]\nwhere = [\"lib\"]\n";
    let main = "from shop import price\nfrom shop import made\nimport tools\nprice.total()\ntools.help()\nmade.go()\n";
    let files = [
        (".gitignore", ".codemap/\nmade.py\n/deep.py\n"),
        ("main.py", main),
        ("pyproject.toml", PYPROJECT),
        ("shop/price.py", "def total(): pass\n"),
        ("lib/tools.py", "def help(): pass\n"),
        ("deep/hidden.py", ""),
        ("same.py", "import deep.hidden\n"),
    ];
    let repository = Repository::new(&files);
    let project = repository.project("", r#"{ "python": true }"#);
    let mut commits = vec![repository.git(&["rev-parse", "HEAD"])];
    let changes: [&[(&str, &str)]; 3] = [
        &[("shop/__init__.py", "price = made = 1\n")],
        &[("pyproject.toml", "[project]\nname = \"shop\"\n")],
        &[("shop/__init__.py", "")],
    ];
    for change in changes {
        repository.write(change);
        commits.push(repository.commit());
    }
    // Git ignores both. In the project, `deep` is this file and not the folder.
    repository.write(&[("shop/made.py", "def go(): pass\n"), ("deep.py", "")]);
    project.index();
    let mut leads = Vec::new();
    for commit in &commits {
        assert!(project.compare(commit, commit), "{commit} isn't a copy");
        let sql = "SELECT group_concat(coalesce(resolved_path, '-'), ' ') FROM
                   (SELECT resolved_path FROM imports ORDER BY file_path, id)";
        let found: String =
            project.new_base(commit).db.query_row(sql, [], |row| row.get(0)).unwrap();
        leads.push(found);
    }
    let package = "shop/__init__.py";
    let expected = [
        "shop/price.py - lib/tools.py deep/hidden.py".to_owned(),
        format!("{package} {package} lib/tools.py deep/hidden.py"),
        format!("{package} {package} - deep/hidden.py"),
        format!("shop/price.py {package} - deep/hidden.py"),
    ];
    assert_eq!(leads, expected);
}

/// It says that `price` isn't the module here, also to an index without it.
#[test]
fn a_package_that_the_project_leaves_out_still_names_its_modules() {
    let files = [
        (".gitignore", ".codemap/\n"),
        ("app/main.py", "from lib import price\nprice.total()\n"),
        ("app/a.py", ""),
        ("app/b.py", ""),
        ("app/c.py", ""),
        ("lib/__init__.py", "price = 1\n"),
        ("lib/price.py", "def total(): pass\n"),
    ];
    let repository = Repository::new(&files);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    repository.write(&[("lib/__init__.py", "")]);
    let settings = r#"{ "python": true, "include": ["app/**/*.py"] }"#;
    let project = repository.project("", settings);
    project.index();
    assert!(project.compare(&commit, "a package that is left out"));
}

/// pnpm links a package at the top into the folders that ask for it. Their
/// imports lead to the files of the commit, not to those of today.
#[test]
fn a_package_can_be_the_top_of_the_repository() {
    let files = [
        IGNORED,
        ("package.json", r#"{ "name": "lib", "exports": { "./*": "./src/*.ts" } }"#),
        ("src/a.ts", "export const a = 1;"),
        ("src/gone.ts", "export const gone = 1;"),
        ("use/package.json", r#"{ "name": "use", "dependencies": { "lib": "workspace:*" } }"#),
        (
            "use/main.ts",
            "import { a } from \"lib/a\";\nimport { gone } from \"lib/gone\";\na + gone;",
        ),
        ("same.ts", "1;"),
    ];
    let repository = Repository::new(&files);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    fs::remove_file(repository.top.join("src/gone.ts")).unwrap();
    fs::create_dir_all(repository.top.join("use/node_modules")).unwrap();
    link("../..", &repository.top.join("use/node_modules/lib")).unwrap();
    let project = repository.project("", "{}");
    project.index();
    assert!(project.compare(&commit, "a package at the top"));
    let sql = "SELECT group_concat(resolved_path, ' ') FROM
               (SELECT resolved_path FROM imports WHERE file_path = 'use/main.ts' ORDER BY id)";
    let leads: String = project.new_base(&commit).db.query_row(sql, [], |row| row.get(0)).unwrap();
    assert_eq!(leads, "src/a.ts src/gone.ts");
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

/// What Git says about the difference isn't all of it.
mod unlike_git_says {
    use super::*;

    const USE: &str = "import { a } from \"./a\";\nimport \"./logo.svg\";\nvoid a;\n";
    const FILES: [(&str, &str); 6] = [
        IGNORED,
        ("a.ts", "export const a = 1;\n"),
        ("b.ts", CODE),
        ("use.ts", USE),
        ("sub/c.ts", "export * from \"../a\";\n"),
        ("sub/d.ts", CODE),
    ];

    /// The commit is the one before `now`, which changes the project.
    #[track_caller]
    fn compare(before: &[(&str, &str)], now: impl FnOnce(&Repository)) {
        let repository = Repository::new(before);
        let commit = repository.git(&["rev-parse", "HEAD"]);
        now(&repository);
        let project = repository.project("", "{}");
        project.index();
        assert!(project.compare(&commit, "before"));
    }

    /// As long as the text of `a.ts`, so that the size tells nothing.
    const EDIT: (&str, &str) = ("a.ts", "export const b = 1;\n");

    #[test]
    fn files_that_git_does_not_look_at() {
        for mark in ["--assume-unchanged", "--skip-worktree"] {
            compare(&FILES, |repository| {
                repository.write(&[EDIT]);
                repository.git(&["update-index", mark, "a.ts"]);
            });
        }
        compare(&FILES, |repository| {
            repository.git(&["sparse-checkout", "set", "--no-cone", "/*", "!/sub/", "!/a.ts"]);
            assert!(!repository.top.join("a.ts").exists());
        });
    }

    /// The disk can have it in another form than a commit that is written now: with
    /// other line ends, or downloaded by git-lfs. That is no difference.
    #[test]
    fn a_file_that_git_calls_the_same_counts_as_in_the_project() {
        let lfs = [("big.ts", "// it\n"), (".gitattributes", "big.ts filter=lfs\n")];
        let repository = Repository::new(&[&FILES[..], &lfs].concat());
        let commit = repository.git(&["rev-parse", "HEAD"]);
        repository.git(&["config", "core.autocrlf", "true"]);
        repository.git(&["config", "filter.lfs.clean", "sed s/downloaded/it/"]);
        repository.git(&["config", "filter.lfs.smudge", "sed s/it/downloaded/"]);
        for path in ["a.ts", "big.ts"] {
            fs::remove_file(repository.top.join(path)).unwrap();
        }
        repository.git(&["checkout", "."]);
        assert_eq!(repository.read("a.ts"), "export const a = 1;\r\n");
        assert_eq!(repository.read("b.ts"), CODE);
        let project = repository.project("", "{}");
        project.index();
        let [found, wanted] = project.copied_and_new(&commit).map(|(mut rows, is_copy)| {
            // They have the size and the hash.
            let files = rows.remove("files").unwrap();
            (files.len(), rows, is_copy)
        });
        assert!(found.2);
        assert_eq!(found.0, wanted.0);
        assert_same(&found.1, &wanted.1, "other forms");
    }

    #[test]
    fn an_edit_that_was_taken_back_after_it_was_indexed() {
        let repository = Repository::new(&FILES);
        let commit = repository.git(&["rev-parse", "HEAD"]);
        let project = repository.project("", "{}");
        repository.write(&[EDIT]);
        project.index();
        repository.git(&["checkout", "a.ts"]);
        assert!(project.compare(&commit, "taken back"));
        repository.write(&[("a.ts", "export const a = 1; // now\n")]);
        assert!(project.compare(&commit, "edited since"));
    }

    #[test]
    fn files_that_no_index_holds() {
        compare(&[&FILES[..], &[("logo.svg", "<svg/>")]].concat(), |repository| {
            fs::remove_file(repository.top.join("logo.svg")).unwrap();
        });
        compare(&FILES, |repository| repository.write(&[("logo.svg", "<svg/>")]));
        compare(&FILES, |repository| {
            repository.write(&[(".gitignore", "*.svg\n.codemap/\n"), ("logo.svg", "<svg/>")]);
        });
    }

    #[test]
    fn what_git_ignores_on_one_side() {
        compare(&FILES, |repository| {
            repository.write(&[(".gitignore", "sub/\n.codemap/\n")]);
            repository.git(&["rm", "-rq", "--cached", "sub"]);
            repository.commit();
        });
        let ignored = [&FILES[1..], &[(".gitignore", "b.ts\n.codemap/\n")]].concat();
        compare(&ignored, |repository| {
            repository.write(&[(".gitignore", ".codemap/\n")]);
            repository.commit();
        });
        let extended = [
            ("tsconfig.json", r#"{ "extends": "./made/tsconfig.json" }"#),
            (".gitignore", "made/\n.codemap/\n"),
            ("alias.ts", "import \"@/a\";\n"),
        ];
        compare(&[&FILES[1..], &extended].concat(), |repository| {
            let paths = r#"{ "compilerOptions": { "paths": { "@/*": ["../*"] } } }"#;
            repository.write(&[("made/tsconfig.json", paths)]);
        });
    }

    #[test]
    fn a_name_in_another_case() {
        compare(&[&FILES[..], &[("logo.svg", "<svg/>")]].concat(), |repository| {
            for (from, to) in [("b.ts", "B.ts"), ("logo.svg", "Logo.svg")] {
                repository.git(&["mv", "-f", from, to]);
            }
            repository.commit();
        });
        // Git doesn't notice it.
        compare(&FILES, |repository| {
            repository.git(&["config", "core.ignorecase", "true"]);
            fs::rename(repository.top.join("b.ts"), repository.top.join("B.ts")).unwrap();
        });
    }

    #[test]
    fn a_submodule_that_moved() {
        let other = Repository::new(&[("s.ts", CODE)]);
        let repository = Repository::new(&FILES);
        repository.git(&["submodule", "add", "-q", other.top.to_str().unwrap(), "vendor/one"]);
        repository.write(&[("use.ts", "import \"./vendor/one/s\";\nimport \"./vendor/two/s\";")]);
        let commit = repository.commit();
        repository.git(&["mv", "vendor/one", "vendor/two"]);
        repository.commit();
        let project = repository.project("", "{}");
        project.index();
        assert!(project.compare(&commit, "submodule"));
    }

    #[test]
    fn a_commit_beside_and_a_merge_with_conflicts() {
        let repository = Repository::new(&FILES);
        repository.git(&["checkout", "-qb", "side"]);
        repository.write(&[("a.ts", "export const a = 3;\n"), ("side.ts", CODE)]);
        fs::remove_file(repository.top.join("b.ts")).unwrap();
        let side = repository.commit();
        repository.git(&["checkout", "-q", "main"]);
        repository.write(&[("a.ts", "export const a = 2;\n"), ("b.ts", "export const b = 1;\n")]);
        repository.commit();
        let project = repository.project("", "{}");
        project.index();
        assert!(project.compare(&side, "beside"));
        assert!(!repository.try_git(&["merge", "side"]));
        project.index();
        assert!(project.compare(&side, "conflicts"));
    }

    #[test]
    fn what_decides_about_imports() {
        let manifest = |main: &str| format!(r#"{{ "name": "lib", "main": "{main}" }}"#);
        let (one, two) = (manifest("one.ts"), manifest("two.ts"));
        let files = [
            IGNORED,
            (
                "package.json",
                r#"{ "name": "all", "workspaces": ["packages/*"], "dependencies": { "x": "1" } }"#,
            ),
            ("package-lock.json", r#"{ "packages": {} }"#),
            ("tsconfig.json", r#"{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }"#),
            ("packages/lib/package.json", &one),
            ("packages/lib/one.ts", CODE),
            ("packages/lib/two.ts", CODE),
            ("src/a.ts", CODE),
            ("other/a.ts", CODE),
            ("app.ts", "import \"lib\";\nimport \"~/a\";\n"),
        ];
        let lock = r#"{ "packages": { "node_modules/x": { "peerDependencies": { "y": "1" } } } }"#;
        for (path, text) in [
            ("packages/lib/package.json", &*two),
            ("tsconfig.json", r#"{ "compilerOptions": { "paths": { "~/*": ["./other/*"] } } }"#),
            ("package.json", r#"{ "name": "all", "dependencies": { "x": "2" } }"#),
            ("package-lock.json", lock),
        ] {
            compare(&files, |repository| repository.write(&[(path, text)]));
        }
    }

    #[test]
    fn a_manifest_above_the_project() {
        let files = [
            IGNORED,
            ("package.json", r##"{ "imports": { "#one": "./shared/one.ts" } }"##),
            ("shared/one.ts", CODE),
            ("app/a.ts", "import \"#one\";\n"),
            ("app/b.ts", CODE),
        ];
        let repository = Repository::new(&files);
        let commit = repository.git(&["rev-parse", "HEAD"]);
        repository.write(&[("package.json", r##"{ "imports": { "#one": "./app/b.ts" } }"##)]);
        repository.commit();
        let project = repository.project("app", "{}");
        project.index();
        assert!(project.compare(&commit, "manifest above"));
    }
}
