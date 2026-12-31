//! Which files decide where imports lead. If one of them changes, the index has
//! to notice it, and if another one does, it must not start anew for nothing.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use codemap_modules::{Project, ResolverInputs, Tsconfig};
use rustc_hash::FxHashSet;
use tempfile::TempDir;

const OLD: &str = r#"{"compilerOptions": {"paths": {"@local/*": ["./old/*"]}}}"#;
const NEW: &str = r#"{"compilerOptions": {"paths": {"@local/*": ["./new/*"]}}}"#;

struct Files {
    _folder: TempDir,
    top: PathBuf,
}

impl Files {
    /// `text` as `path: content`, one on each line.
    fn new(files: &[(&str, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let top = dunce::canonicalize(folder.path()).unwrap();
        fs::create_dir(top.join("app")).unwrap();
        let files_of_test = Self { _folder: folder, top };
        files_of_test.write(files);
        files_of_test
    }

    fn write(&self, files: &[(&str, &str)]) {
        for (path, text) in files {
            let path = self.top.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }

    fn fingerprint_of(&self, project: &str, tsconfig: &Tsconfig) -> String {
        let excluded = ["node_modules", "dist"].map(str::to_owned);
        let project = Project {
            root: &self.top.join(project),
            tsconfig,
            exclude_dir_names: &excluded,
            exclude_tracked_dir_names: &excluded[..1],
            languages: &[],
        };
        ResolverInputs::read(&project, &FxHashSet::default(), None).fingerprint
    }

    fn fingerprint(&self) -> String {
        self.fingerprint_of("app", &Tsconfig::Nearest)
    }
}

/// The project is in `app`.
#[track_caller]
fn assert_counts(what: &str, files: &[(&str, &str)], change: (&str, &str)) {
    let files = Files::new(files);
    let before = files.fingerprint();
    assert_eq!(files.fingerprint(), before, "{what}: nothing has changed");
    files.write(&[change]);
    assert_ne!(files.fingerprint(), before, "{what}");
}

#[test]
fn a_tsconfig_counts_with_all_that_it_extends() {
    let base = ("app/base.json", OLD);
    let change = ("app/base.json", NEW);
    let direct = [("app/tsconfig.json", r#"{"extends": "./base.json"}"#), base];
    assert_counts("a base", &direct, change);
    let commented = "{\n  // The aliases are there.\n  \"extends\": \"./base.json\",\n}\n";
    assert_counts("behind a comment", &[("app/tsconfig.json", commented), base], change);
    let two_steps = [
        ("app/tsconfig.json", r#"{"extends": "./middle.json"}"#),
        ("app/middle.json", r#"{"extends": "./base.json"}"#),
        base,
    ];
    assert_counts("a base of a base", &two_steps, change);
    let dots = r#"{"extends": "./..shared/base.json"}"#;
    assert_counts(
        "a folder with dots",
        &[("app/tsconfig.json", dots), ("app/..shared/base.json", OLD)],
        ("app/..shared/base.json", NEW),
    );
    let outside = r#"{"extends": "../shared/base.json"}"#;
    assert_counts(
        "outside of the project",
        &[("app/tsconfig.json", outside), ("shared/base.json", OLD)],
        ("shared/base.json", NEW),
    );
    let missing = [("app/tsconfig.json", r#"{"extends": "./base.json"}"#)];
    assert_counts("a base that was missing", &missing, base);
    let referenced = [
        ("app/tsconfig.json", r#"{"references": [{"path": "./tsconfig.lib.json"}]}"#),
        ("app/tsconfig.lib.json", OLD),
    ];
    assert_counts("a referenced one", &referenced, ("app/tsconfig.lib.json", NEW));
}

#[test]
fn a_manifest_counts_wherever_an_import_may_find_it() {
    let source = ("app/src/a.ts", "export const a = 1;");
    for (what, before, after) in [
        ("imports", r##"{"imports": {"#a": "./a.ts"}}"##, r##"{"imports": {"#a": "./b.ts"}}"##),
        ("the name", r#"{"name": "a", "exports": "./a"}"#, r#"{"name": "b", "exports": "./a"}"#),
        ("exports", r#"{"name": "a", "exports": "./a"}"#, r#"{"name": "a", "exports": "./b"}"#),
        ("main", r#"{"main": "./a.ts"}"#, r#"{"main": "./b.ts"}"#),
        ("module", r#"{"module": "./a.ts"}"#, r#"{"module": "./b.ts"}"#),
        ("one that isn't JSON", r#"{ "name": "#, r#"{ "main": "#),
    ] {
        for place in ["app/package.json", "app/packages/nested/package.json", "package.json"] {
            // Above the project, one that can't be read has no fields.
            assert_counts(
                &format!("{what} in {place}"),
                &[source, (place, before)],
                (place, after),
            );
        }
    }

    let above = ("package.json", r#"{"name": "all", "main": "./old.ts"}"#);
    let changed = ("package.json", r#"{"name": "all", "main": "./new.ts"}"#);
    let own = ("app/package.json", r#"{"name": "app"}"#);
    assert_counts("behind another one", &[above, own, source], changed);
    let git_folder = ("app/.git/HEAD", "ref: refs/heads/main\n");
    assert_counts("above a repository", &[above, own, git_folder], changed);
    let git_file = ("app/.git", "gitdir: /elsewhere/.git/worktrees/app\n");
    assert_counts("above a worktree", &[above, git_file], changed);
}

#[test]
fn a_manifest_counts_when_it_comes_and_goes() {
    let files = Files::new(&[("app/package.json", r#"{"name": "app"}"#)]);
    let without = files.fingerprint();
    files.write(&[("app/src/package.json", r##"{"imports": {"#a": "./a.ts"}}"##)]);
    let with = files.fingerprint();
    assert_ne!(with, without);
    fs::remove_file(files.top.join("app/src/package.json")).unwrap();
    assert_eq!(files.fingerprint(), without);
}

/// The project can be an installed package itself.
#[test]
fn a_project_in_node_modules_is_like_any_other() {
    let files = Files::new(&[
        ("node_modules/package.json", r#"{"main": "./a.ts"}"#),
        ("node_modules/app/package.json", r#"{"name": "app"}"#),
    ]);
    let read = || files.fingerprint_of("node_modules/app", &Tsconfig::Nearest);
    let mut seen = vec![read()];
    for (path, text) in [
        ("node_modules/app/src/package.json", r#"{"main": "./a.ts"}"#),
        ("node_modules/app/src/package.json", r#"{"main": "./b.ts"}"#),
        ("node_modules/package.json", r#"{"main": "./b.ts"}"#),
    ] {
        files.write(&[(path, text)]);
        let now = read();
        assert!(!seen.contains(&now), "{path} {text}");
        seen.push(now);
    }
}

#[test]
fn what_no_import_reads_does_not_count() {
    let manifest = ("app/package.json", r#"{"name": "app"}"#);
    for (what, before, after) in [
        (
            "an installed package",
            ("app/node_modules/x/package.json", r#"{"name": "x", "exports": "./a.ts"}"#),
            r#"{"name": "x", "exports": "./b.ts"}"#,
        ),
        (
            "a folder that is left out",
            ("app/dist/package.json", r#"{"main": "./a.ts"}"#),
            r#"{"main": "./b.ts"}"#,
        ),
        ("a jsconfig that nobody names", ("app/jsconfig.json", OLD), NEW),
        (
            "other fields",
            (
                "app/lib/package.json",
                r#"{"version": "1.0.0", "type": "module", "scripts": {"a": "b"}, "browser": "./a"}"#,
            ),
            r#"{"version": "2.0.0", "type": "commonjs", "scripts": {}, "browser": "./b"}"#,
        ),
    ] {
        let files = Files::new(&[manifest, before]);
        let fingerprint = files.fingerprint();
        files.write(&[(before.0, after)]);
        assert_eq!(files.fingerprint(), fingerprint, "{what}");
    }
}

#[test]
fn a_config_with_another_name_counts_if_a_setting_names_it() {
    let files = Files::new(&[
        ("app/jsconfig.json", r#"{"extends": "./base.json"}"#),
        ("app/base.json", OLD),
    ]);
    let setting = Tsconfig::File(files.top.join("app/jsconfig.json"));
    let before = files.fingerprint_of("app", &setting);
    files.write(&[("app/base.json", NEW)]);
    assert_ne!(files.fingerprint_of("app", &setting), before);
}

/// Size and time are the same, only the text isn't.
#[test]
fn the_text_of_a_manifest_decides() {
    let path = "app/package.json";
    let files = Files::new(&[(path, r#"{"main": "./a.ts"}"#)]);
    let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    let set_time = |path: &Path| {
        File::options().write(true).open(path).unwrap().set_modified(time).unwrap();
    };
    set_time(&files.top.join(path));
    let before = files.fingerprint();
    files.write(&[(path, r#"{"main": "./b.ts"}"#)]);
    set_time(&files.top.join(path));
    assert_ne!(files.fingerprint(), before);
}

#[cfg(unix)]
#[test]
fn a_config_behind_a_link_counts() {
    use std::os::unix::fs::symlink;

    let files = Files::new(&[("shared.json", "{}")]);
    symlink(files.top.join("shared.json"), files.top.join("app/tsconfig.json")).unwrap();
    let before = files.fingerprint();
    files.write(&[("shared.json", NEW)]);
    assert_ne!(files.fingerprint(), before);

    let files = Files::new(&[
        ("app/tsconfig.json", r#"{"extends": "shared/base.json"}"#),
        ("app/shared/package.json", r#"{"name": "shared"}"#),
        ("app/shared/base.json", OLD),
    ]);
    fs::create_dir(files.top.join("app/node_modules")).unwrap();
    symlink(files.top.join("app/shared"), files.top.join("app/node_modules/shared")).unwrap();
    let before = files.fingerprint();
    files.write(&[("app/shared/base.json", NEW)]);
    assert_ne!(files.fingerprint(), before);
}
