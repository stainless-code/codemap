//! The files and the index of another commit, for projects as Git has them.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;

use codemap_commits::{Base, BaseIndex, Location, OldSettings};
use codemap_project::Config;
use codemap_project::config::{Overrides, UserConfig};

use crate::repository::{CODE, NO_FILES, NOTHING, Repository};

impl Repository {
    pub(crate) fn project(&self, folder: &str, settings: &str) -> Project {
        let root = if folder.is_empty() { self.top.clone() } else { self.top.join(folder) };
        let file = self.top.join(".git").join("settings.json");
        fs::write(&file, settings).unwrap();
        let user = UserConfig::read(&file, &root, &mut |line| panic!("{line}")).unwrap();
        let state_dir = root.join(".codemap");
        // As every command does when it begins.
        drop(fs::create_dir_all(&state_dir));
        let overrides = Overrides::default();
        let config = Config::resolve(&root, &state_dir, user, &overrides, &mut |_| {}).unwrap();
        Project { config }
    }
}

pub(crate) struct Project {
    pub(crate) config: Config,
}

impl Project {
    fn base<'a>(&'a self, commit: &'a str) -> Base<'a> {
        Base { config: &self.config, commit, user: &self.config.user, with_all_files: false }
    }

    pub(crate) fn open(&self, commit: &str) -> BaseIndex {
        self.base(commit).open().unwrap()
    }

    pub(crate) fn cache(&self) -> PathBuf {
        self.config.state_dir.join("audit-cache")
    }

    fn unfinished(&self) -> Vec<String> {
        let names = fs::read_dir(self.cache()).unwrap().flatten();
        let names = names.map(|entry| entry.file_name().to_string_lossy().into_owned());
        names.filter(|name| name.starts_with(".tmp.")).collect()
    }
}

fn indexed(base: &BaseIndex) -> Vec<String> {
    let mut paths = base.db.prepare("SELECT path FROM files ORDER BY path").unwrap();
    paths.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
}

/// When the index was written. Another one has another time.
fn built_at(base: &BaseIndex) -> std::time::SystemTime {
    fs::metadata(&base.config.database).unwrap().modified().unwrap()
}

#[derive(Debug, PartialEq, Eq)]
enum State {
    Contents,
    Empty,
    Absent,
}
use State::{Absent, Contents, Empty};

fn expect_states(folder: &str, settings: &str, files: &[(&str, &str, State)]) {
    let written: Vec<_> = files.iter().map(|(path, text, _)| (*path, *text)).collect();
    let repository = Repository::new(&written);
    let project = repository.project(folder, settings);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let base = project.open(&commit);
    let top = base.config.root.ancestors().nth(Path::new(folder).components().count()).unwrap();
    for (path, _, state) in files {
        let found = match fs::symlink_metadata(top.join(path)) {
            Err(_) => Absent,
            Ok(found) if found.len() == 0 => Empty,
            Ok(_) => Contents,
        };
        assert_eq!(found, *state, "{path}");
    }
}

#[test]
fn only_files_that_an_index_reads_have_contents() {
    expect_states(
        "",
        "{}",
        &[
            ("src/a.ts", CODE, Contents),
            ("src/a.css", ".a {}", Contents),
            ("src/A.vue", "<template />", Contents),
            ("README.md", "# a", Contents),
            (".github/workflows/ci.yml", "on: push", Contents),
            ("src/a.scss", "$a: 1;", Empty),
            ("src/logo.svg", "<svg/>", Empty),
            ("notes.txt", "text", Empty),
            (".vscode/logo.png", "png", Empty),
            ("vendor/jquery.min.js", "var a;", Empty),
        ],
    );
    expect_states(
        "",
        r#"{ "include": ["{lib,x}/**/*.ts", "!x/**"] }"#,
        &[("lib/deep/a.ts", CODE, Contents), ("x/b.ts", CODE, Empty), ("c.ts", CODE, Empty)],
    );
    expect_states(
        "",
        r#"{ "excludeDirNames": ["generated"], "skipBundledFiles": false }"#,
        &[
            ("src/a.ts", CODE, Contents),
            ("src/generated/b.ts", CODE, Empty),
            ("vendor/jquery.min.js", "var a;", Contents),
        ],
    );
}

#[test]
fn manifests_have_contents_also_above_the_project() {
    expect_states(
        "app",
        r#"{ "include": ["**/*.ts"] }"#,
        &[
            ("package.json", "{}", Contents),
            ("pnpm-workspace.yaml", "packages: []", Contents),
            ("yarn.lock", "# yarn", Contents),
            ("other/a.ts", CODE, Absent),
            ("other/package.json", "{}", Contents),
            ("app/package-lock.json", "{}", Contents),
            ("app/data.json", "{}", Empty),
            ("app/a.ts", CODE, Contents),
        ],
    );
}

#[test]
fn tsconfigs_have_contents_whatever_their_names() {
    expect_states(
        "",
        r#"{ "include": ["**/*.ts"] }"#,
        &[
            (
                "tsconfig.json",
                r#"{"extends":"./.config/base.json","references":[{"path":"./tsconfig.lib.json"}]}"#,
                Contents,
            ),
            (".config/base.json", r#"{"extends":"../configs/strict"}"#, Contents),
            (".config/unused.json", "{}", Empty),
            ("configs/strict.json", "{}", Contents),
            ("tsconfig.lib.json", "{}", Contents),
        ],
    );
    expect_states(
        "",
        r#"{ "include": ["**/*.ts"], "tsconfigPath": "build/ts.paths.json" }"#,
        &[
            ("build/ts.paths.json", r#"{"extends":"./ts.base.json"}"#, Contents),
            ("build/ts.base.json", "{}", Contents),
            ("build/other.json", "{}", Empty),
        ],
    );
    expect_states(
        "app",
        "{}",
        &[
            ("tsconfig.base.json", "{}", Contents),
            ("tsconfig.other.json", "{}", Absent),
            ("app/tsconfig.json", r#"{"extends":"../tsconfig.base.json"}"#, Contents),
        ],
    );
}

#[test]
fn all_files_get_their_contents_for_a_search() {
    let files = [("app/a.ts", CODE), ("app/notes.txt", "text"), ("other.txt", "text")];
    let repository = Repository::new(&files);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let project = repository.project("app", "{}");
    let mut base = project.open(&commit);
    let notes = base.config.root.join("notes.txt");
    assert_eq!(fs::read_to_string(&notes).unwrap(), "");

    let paths = base.write_all_files(&project.config, &commit).unwrap();
    assert_eq!(paths, ["a.ts", "notes.txt"]);
    assert_eq!(fs::read_to_string(&notes).unwrap(), "text");
    assert!(!base.config.root.join("../other.txt").exists());
    assert_eq!(project.unfinished(), NOTHING);
}

#[test]
fn a_commit_is_indexed_once() {
    let repository = Repository::new(&[("src/a.ts", CODE)]);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    repository.write(&[("src/b.ts", CODE)]);
    let lock = repository.top.join(".git/index.lock");
    fs::write(&lock, "").unwrap();
    let index = fs::read(repository.top.join(".git/index")).unwrap();
    let project = repository.project("", "{}");

    let first = project.open(&commit);
    assert_eq!(indexed(&first), ["src/a.ts"]);
    assert_eq!(built_at(&project.open(&commit)), built_at(&first));
    assert_eq!(project.unfinished(), NOTHING);
    assert!(!first.config.root.join(".git").exists());
    assert_eq!(fs::read(repository.top.join(".git/index")).unwrap(), index);

    let other = repository.project("", r#"{ "include": ["**/*.css"] }"#);
    assert_eq!(indexed(&other.open(&commit)), NOTHING);
}

#[test]
fn other_installed_packages_make_another_index() {
    let repository = Repository::new(&[("a.ts", CODE), (".gitignore", "node_modules")]);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let project = repository.project("", "{}");
    let before = built_at(&project.open(&commit));

    repository.write(&[("node_modules/lib/package.json", "{}")]);
    let with_lib = project.open(&commit);
    assert_ne!(built_at(&with_lib), before);
    assert!(with_lib.config.root.join("node_modules/lib/package.json").exists());

    // A hidden folder is the cache of a tool.
    repository.write(&[("node_modules/.cache/x.bin", "x")]);
    assert_eq!(built_at(&project.open(&commit)), built_at(&with_lib));

    // Windows doesn't delete an index that is open.
    drop(with_lib);
    codemap_commits::tidy_cache(&project.config.state_dir, None);
    fs::remove_dir_all(project.cache()).unwrap();
    assert!(repository.top.join("node_modules/lib/package.json").exists());
}

#[test]
fn only_leftovers_of_stopped_runs_are_removed() {
    let repository = Repository::new(&[("a.ts", CODE)]);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let project = repository.project("", "{}");
    let mut stopped = Command::new("git").arg("--version").stdout(Stdio::null()).spawn().unwrap();
    stopped.wait().unwrap();
    let place = |name: &str| project.cache().join(name);
    let gone = place(&format!(".tmp.{commit}.{}.1.0", stopped.id()));
    let running = place(&format!(".tmp.{commit}.{}.1.0", std::process::id()));
    let (unknown, old) = (place(".tmp.of-something-else"), place(&format!("v1-{commit}")));
    for folder in [&gone, &running, &unknown, &old] {
        fs::create_dir_all(folder).unwrap();
    }
    project.open(&commit);
    let stays = [&gone, &running, &unknown, &old].map(|folder| folder.exists());
    assert_eq!(stays, [false, true, true, false]);
}

#[test]
fn two_runs_at_once_both_get_the_index() {
    let repository = Repository::new(&[("a.ts", CODE)]);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let project = repository.project("", "{}");
    thread::scope(|scope| {
        let runs = [(); 3].map(|()| scope.spawn(|| indexed(&project.open(&commit))));
        for run in runs {
            assert_eq!(run.join().unwrap(), ["a.ts"]);
        }
    });
    assert_eq!(project.unfinished(), NOTHING);
}

#[test]
fn a_missing_commit_has_a_reason() {
    let repository = Repository::new(&NO_FILES);
    let project = repository.project("", "{}");
    let reason = project.base(&"0".repeat(40)).open().unwrap_err().to_string();
    assert!(reason.contains("aren't in this clone"), "{reason}");
    assert_eq!(project.unfinished(), NOTHING);
}

#[test]
fn a_project_in_a_folder_of_the_repository() {
    let repository = Repository::new(&[("other.txt", "other")]);
    let before = repository.git(&["rev-parse", "HEAD"]);
    let folder = "packages/app [id] ünïcode";
    let names = ["src/a.ts", if cfg!(windows) { "src/-b.ts" } else { "src/-line\nbreak.ts" }];
    repository.write(&names.map(|name| (Path::new(folder).join(name), CODE)));
    let commit = repository.commit();
    let project = repository.project(folder, "{}");

    let base = project.open(&commit);
    assert!(base.config.root.ends_with(folder));
    assert!(names.iter().all(|name| base.config.root.join(name).exists()));
    assert_eq!(built_at(&project.open(&commit)), built_at(&base));
    // The folder didn't exist then.
    assert_eq!(indexed(&project.open(&before)), NOTHING);

    drop(base);
    fs::rename(repository.top.join(folder), repository.top.join("packages/web")).unwrap();
    assert_eq!(indexed(&repository.project("packages/web", "{}").open(&commit)), NOTHING);
}

/// Its config may name the place of the project's own index.
#[test]
fn the_config_of_a_commit_has_no_say_in_where_its_index_is() {
    let repository = Repository::new(&[("a.ts", CODE)]);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let project = repository.project("", r#"{ "databasePath": "own.db" }"#);
    let own = repository.top.join("own.db");
    assert_eq!(project.config.database, own);
    let base = project.open(&commit);
    assert_eq!(indexed(&base), ["a.ts"]);
    assert!(base.config.database.starts_with(project.cache()));
    assert!(!own.exists());
}

#[test]
fn files_are_as_they_were_committed() {
    let pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:abc123\nsize 999\n";
    let files = [
        (".gitattributes", "ignored.ts export-ignore\nid.ts export-subst\n*.json filter=lfs\n"),
        ("ignored.ts", CODE),
        ("id.ts", "export const id = \"$Id$\";\n"),
        ("big.json", pointer),
        ("drop/d.ts", CODE),
    ];
    let repository = Repository::new(&files);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    repository.git(&["config", "filter.lfs.smudge", "echo downloaded"]);
    repository.git(&["config", "filter.lfs.clean", "cat"]);
    repository.git(&["config", "filter.lfs.required", "true"]);
    repository.git(&["sparse-checkout", "set", "keep"]);
    assert!(!repository.top.join("drop/d.ts").exists());

    let base = repository.project("", "{}").open(&commit);
    for (path, text) in &files[1..] {
        assert_eq!(fs::read_to_string(base.config.root.join(path)).unwrap(), *text, "{path}");
    }
}

#[test]
fn a_submodule_is_an_empty_folder() {
    let other = Repository::new(&[("s.ts", CODE)]);
    let repository = Repository::new(&[("a.ts", CODE)]);
    let source = other.top.to_str().unwrap();
    repository.git(&["submodule", "add", "-q", source, "vendor/sub"]);
    let commit = repository.commit();
    let base = repository.project("", "{}").open(&commit);
    assert_eq!(indexed(&base), ["a.ts"]);
    assert_eq!(fs::read_dir(base.config.root.join("vendor/sub")).unwrap().count(), 0);
}

#[test]
fn names_that_the_disk_takes_for_the_same() {
    let repository = Repository::new(&NO_FILES);
    let commit = repository
        .commit_entries(&[("100644", "NOTES.txt", "text"), ("100644", "notes.txt", "text")]);
    let project = repository.project("", "{}");
    let mut base = project.open(&commit);
    let paths = base.write_all_files(&project.config, &commit).unwrap();
    assert_eq!(paths, ["NOTES.txt", "notes.txt"]);
    assert_eq!(base.unwritten, NOTHING);
    assert_eq!(fs::read_to_string(base.config.root.join("notes.txt")).unwrap(), "text");
}

#[test]
fn a_commit_with_names_that_git_refuses_is_refused() {
    let repository = Repository::new(&NO_FILES);
    let project = repository.project("", "{}");
    for folder in ["..", ".", ".git", ".GIT"] {
        let commit = repository.commit_in_folder(folder);
        let reason = project.base(&commit).open().unwrap_err().to_string();
        assert!(reason.contains("Git doesn't write files with such a name"), "{reason}");
        assert_eq!(project.unfinished(), NOTHING);
        assert!(!project.cache().join("x.ts").exists());
    }
}

mod links {
    use super::*;
    use crate::link::link;

    #[test]
    fn a_link_stays_one_and_its_target_can_be_read() {
        let files = [
            ("configs/ts.json", r#"{"compilerOptions":{}}"#),
            ("assets/logo.png", "png"),
            ("assets/other.png", "png"),
        ];
        let repository = Repository::new(&files);
        link("configs/ts.json", &repository.top.join("tsconfig.json")).unwrap();
        link("assets/logo.png", &repository.top.join("logo.png")).unwrap();
        let commit = repository.commit();
        let base = repository.project("", r#"{ "include": ["**/*.ts"] }"#).open(&commit);
        let read = |path: &str| fs::read_to_string(base.config.root.join(path)).unwrap();
        assert_eq!(read("tsconfig.json"), files[0].1);
        assert_eq!(read("logo.png"), "png");
        assert_eq!(read("assets/other.png"), "");
        assert!(base.config.root.join("logo.png").is_symlink());
    }

    #[test]
    fn nothing_is_written_through_a_link_out_of_the_cache() {
        let outside = tempfile::tempdir().unwrap();
        let repository = Repository::new(&NO_FILES);
        let commit = repository.commit_entries(&[
            ("100644", "Tsconfig.json/x.txt", "text"),
            ("100644", "Tsconfig.json/deep/y.txt", "text"),
            ("100644", "a.ts", CODE),
            ("120000", "tsconfig.json", outside.path().to_str().unwrap()),
        ]);
        let project = repository.project("", "{}");
        let mut base = project.open(&commit);
        base.write_all_files(&project.config, &commit).unwrap();
        assert_eq!(base.unwritten, NOTHING);
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    }

    /// A folder that a commit can lead to, and what is in it afterwards.
    struct Outside {
        folder: tempfile::TempDir,
    }

    impl Outside {
        fn new() -> Self {
            let folder = tempfile::tempdir().unwrap();
            fs::write(folder.path().join("index.db"), "IMPORTANT").unwrap();
            fs::write(folder.path().join("secret.ts"), "export const secret = 1;\n").unwrap();
            Self { folder }
        }

        fn path(&self) -> &str {
            self.folder.path().to_str().unwrap()
        }

        fn assert_untouched(&self, after: &str) {
            let mut left: Vec<_> = fs::read_dir(self.folder.path())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            left.sort_unstable();
            assert_eq!(left, ["index.db", "secret.ts"], "{after}");
            let text = fs::read_to_string(self.folder.path().join("index.db")).unwrap();
            assert_eq!(text, "IMPORTANT", "{after}");
        }
    }

    #[test]
    fn a_commit_lets_nothing_be_written_outside() {
        for (folder, name) in [
            ("", ".codemap"),
            ("", "base.json"),
            ("", "index.db"),
            ("", "node_modules"),
            ("packages/app", "packages"),
            ("packages/app", "packages/app"),
            ("packages/app", "packages/app/.codemap"),
        ] {
            let outside = Outside::new();
            let repository = Repository::new(&[(Path::new(folder).join("a.ts"), CODE)]);
            repository.write(&[(".git/info/exclude", "node_modules")]);
            repository.write(&[(Path::new(folder).join("node_modules/lib/package.json"), "{}")]);
            let target = if name == "base.json" {
                format!("{}/new", outside.path())
            } else {
                outside.path().to_owned()
            };
            let commit = repository.commit_entries(&[("120000", name, &target)]);
            let project = repository.project(folder, "{}");
            let mut base = project.open(&commit);
            assert_eq!(indexed(&base), NOTHING, "{name}");
            base.write_all_files(&project.config, &commit).unwrap();
            outside.assert_untouched(name);
        }
    }

    #[test]
    fn a_commit_lets_nothing_be_read_outside() {
        let outside = Outside::new();
        let files = [("src/today.ts", CODE), ("node_modules/lib/package.json", "{}")];
        let repository = Repository::new(&files);
        let top = repository.top.to_str().unwrap();
        for links in [
            &[("120000", "src", outside.path())][..],
            &[("120000", "src", "hop"), ("120000", "hop", outside.path())],
            // The project as it is now.
            &[("120000", "src", &format!("{top}/src"))],
            &[("120000", "src", "../../../../src")],
            &[("120000", "src", "../../../../../src")],
            &[("120000", "src", "node_modules/../src/../src")],
            &[("120000", "src", "node_modules/lib/../../src")],
        ] {
            let commit = repository.commit_entries(links);
            let base = repository.project("", r#"{ "include": ["src/**/*.ts"] }"#).open(&commit);
            assert_eq!(indexed(&base), NOTHING, "{links:?}");
            assert!(!base.config.root.join("src").is_symlink(), "{links:?}");
        }
    }

    #[test]
    fn links_within_a_commit_lead_to_its_files() {
        let repository = Repository::new(&NO_FILES);
        let commit = repository.commit_entries(&[
            ("100644", "real/a.ts", CODE),
            ("120000", "again", "one"),
            ("120000", "one", "./real/../real"),
            ("120000", "round", "round"),
            ("120000", "to/file.ts", "../again/a.ts"),
        ]);
        let base = repository.project("", "{}").open(&commit);
        assert_eq!(indexed(&base), ["real/a.ts"]);
        for path in ["again/a.ts", "one/a.ts", "to/file.ts"] {
            assert_eq!(fs::read_to_string(base.config.root.join(path)).unwrap(), CODE, "{path}");
        }
    }

    /// Without links, Git makes a file with the target in their place.
    #[test]
    fn a_repository_without_links_has_files_there() {
        let repository = Repository::new(&NO_FILES);
        repository.git(&["config", "core.symlinks", "false"]);
        let commit =
            repository.commit_entries(&[("120000", "a.ts", "../b.ts"), ("100644", "c.ts", CODE)]);
        let base = repository.project("", "{}").open(&commit);
        assert_eq!(fs::read_to_string(base.config.root.join("a.ts")).unwrap(), "../b.ts");
    }

    #[test]
    fn a_config_behind_a_link_out_is_refused() {
        let outside = tempfile::tempdir().unwrap();
        let elsewhere = outside.path().join("config.json");
        fs::write(&elsewhere, "{}").unwrap();
        let repository = Repository::new(&NO_FILES);
        let commit = repository.commit_entries(&[
            ("120000", ".codemap", "conf"),
            ("120000", "conf/config.json", elsewhere.to_str().unwrap()),
        ]);
        let state_dir = repository.top.join(".codemap");
        let location = Location {
            root: &repository.top,
            state_dir: &state_dir,
            config_file: None,
            may_run: true,
        };
        let reason = OldSettings::read(location, &commit, &mut |_| {}).unwrap_err().to_string();
        assert!(reason.contains("conf/config.json is a link that leads out"), "{reason}");
    }

    #[test]
    fn packages_outside_the_project_stay_when_the_cache_goes() {
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("keep.txt"), "keep").unwrap();
        let repository = Repository::new(&[("a.ts", CODE)]);
        let commit = repository.git(&["rev-parse", "HEAD"]);
        fs::create_dir(repository.top.join("node_modules")).unwrap();
        link(outside.path(), &repository.top.join("node_modules/lib")).unwrap();
        let project = repository.project("", "{}");
        let base = project.open(&commit);
        assert!(base.config.root.join("node_modules/lib/keep.txt").exists());
        drop(base);
        fs::remove_dir_all(project.cache()).unwrap();
        assert!(outside.path().join("keep.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_state_folder_that_nobody_can_write_to_has_a_reason() {
        use std::os::unix::fs::PermissionsExt;
        let repository = Repository::new(&[("a.ts", CODE)]);
        let commit = repository.git(&["rev-parse", "HEAD"]);
        let project = repository.project("", "{}");
        let state_dir = &project.config.state_dir;
        fs::set_permissions(state_dir, fs::Permissions::from_mode(0o555)).unwrap();
        let opened = project.base(&commit).open();
        fs::set_permissions(state_dir, fs::Permissions::from_mode(0o755)).unwrap();
        // Root may write anywhere.
        if let Err(reason) = opened {
            assert!(reason.to_string().contains("codemap can't write to"), "{reason}");
        }
    }
}
