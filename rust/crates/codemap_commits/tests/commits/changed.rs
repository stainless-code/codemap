//! Which files differ from another commit.

use std::fs;
use std::path::Path;

use codemap_commits::{
    ChangedFile, NoBase, Place, changed_since, changed_to_working_tree, merge_base, moved_paths,
    project_folder,
};

use crate::repository::{CODE, NO_FILES, NOTHING, Repository};

impl Repository {
    fn since(&self, folder: &str, commit: &str) -> Vec<String> {
        let root = self.top.join(folder);
        let place = Place { root: &root, state_dir: &root.join(".codemap") };
        let mut files: Vec<_> = changed_since(place, commit, false).unwrap().into_iter().collect();
        files.sort_unstable();
        files
    }

    fn to_working_tree(&self, folder: &str, commit: &str) -> (Vec<ChangedFile>, usize) {
        let root = self.top.join(folder);
        let place = Place { root: &root, state_dir: &root.join(".codemap") };
        let mut changed = changed_to_working_tree(place, commit).unwrap();
        changed.files.sort_unstable_by(|a, b| a.after.cmp(&b.after));
        (changed.files, changed.outside_project)
    }
}

fn file(before: Option<&str>, after: Option<&str>) -> ChangedFile {
    ChangedFile { before: before.map(str::to_owned), after: after.map(str::to_owned) }
}

#[test]
fn committed_edited_and_new_files_are_listed() {
    let long = "export const x = 1;\n".repeat(9);
    let files = [
        ("src/a b.ts", CODE),
        ("src/old.ts", &long),
        ("src/gone.ts", ".gone {}\n"),
        ("c.ts", CODE),
    ];
    let repository = Repository::new(&files);
    let base = repository.git(&["rev-parse", "HEAD"]);
    assert_eq!(repository.since("", "HEAD"), NOTHING);

    repository.git(&["mv", "src/old.ts", "src/moved.ts"]);
    repository.write(&[("src/a b.ts", "export const a = 1;\n")]);
    repository.commit();
    fs::remove_file(repository.top.join("src/gone.ts")).unwrap();
    repository.write(&[("new/deep/n.ts", CODE), (".codemap/index.db", ""), ("c.ts", "1;\n")]);

    assert_eq!(
        repository.since("", &base),
        ["c.ts", "new/deep/n.ts", "src/a b.ts", "src/gone.ts", "src/moved.ts"]
    );
    let (changed, outside) = repository.to_working_tree("", &base);
    assert_eq!(
        changed,
        [
            file(Some("src/gone.ts"), None),
            file(Some("c.ts"), Some("c.ts")),
            file(None, Some("new/deep/n.ts")),
            file(Some("src/a b.ts"), Some("src/a b.ts")),
            file(Some("src/old.ts"), Some("src/moved.ts")),
        ]
    );
    assert_eq!(outside, 0);
    let moved = moved_paths(&changed);
    assert_eq!(moved.len(), 1);
    assert_eq!(moved["src/old.ts"], "src/moved.ts");
}

#[test]
fn a_project_in_a_folder_has_its_own_paths() {
    let repository = Repository::new(&[("app/a.ts", CODE), ("other/b.ts", CODE)]);
    let base = repository.git(&["rev-parse", "HEAD"]);
    repository.write(&[("app/a.ts", "1;\n"), ("app/n.ts", CODE), ("other/b.ts", "1;\n")]);
    assert_eq!(repository.since("app", &base), ["a.ts", "n.ts"]);
    let (changed, outside) = repository.to_working_tree("app", &base);
    assert_eq!(changed, [file(Some("a.ts"), Some("a.ts")), file(None, Some("n.ts"))]);
    assert_eq!(outside, 1);
}

#[test]
fn a_worktree_and_a_submodule_have_their_own_changes() {
    let repository = Repository::new(&[("a.ts", CODE)]);
    let commit = repository.git(&["rev-parse", "HEAD"]);
    repository.git(&["worktree", "add", "-q", "worktree"]);
    let other = Repository::new(&[("other.ts", CODE)]);
    other.git(&["submodule", "add", "-q", repository.top.to_str().unwrap(), "sub"]);
    let places = [repository.top.join("worktree"), other.top.join("sub")];
    for root in places {
        fs::write(root.join("new.ts"), CODE).unwrap();
        let place = Place { root: &root, state_dir: &root.join(".codemap") };
        assert_eq!(merge_base(&root, "HEAD").unwrap(), commit);
        let changed: Vec<_> = changed_since(place, &commit, true).unwrap().into_iter().collect();
        assert_eq!(changed, ["new.ts"], "{root:?}");
    }
}

#[test]
fn asking_leaves_the_index_of_git_as_it_is() {
    let repository = Repository::new(&[("a.ts", CODE)]);
    repository.write(&[("a.ts", CODE), ("n.ts", CODE)]);
    let index = repository.top.join(".git/index");
    let commit = repository.git(&["rev-parse", "HEAD"]);
    let before = fs::read(&index).unwrap();
    repository.since("", &commit);
    repository.to_working_tree("", &commit);
    assert_eq!(fs::read(&index).unwrap(), before);
}

#[test]
fn a_base_is_where_the_branches_part() {
    let repository = Repository::new(&NO_FILES);
    let parted = repository.git(&["rev-parse", "HEAD"]);
    repository.git(&["checkout", "-q", "-b", "feature"]);
    repository.write(&[("app/a.ts", CODE)]);
    let feature = repository.commit();
    repository.git(&["checkout", "-q", "main"]);
    repository.commit();
    repository.git(&["checkout", "-q", "feature"]);

    let app = repository.top.join("app");
    assert_eq!(merge_base(&repository.top, "main").unwrap(), parted);
    assert_eq!(merge_base(&app, "HEAD").unwrap(), feature);
    assert_eq!(project_folder(&app), "app");
}

#[test]
fn a_base_that_is_missing_has_a_reason() {
    let reason = |root: &Path, name: &str| merge_base(root, name).unwrap_err();
    let outside = tempfile::tempdir().unwrap();
    assert_eq!(reason(outside.path(), "main"), NoBase::NoRepository);

    let repository = Repository::new(&NO_FILES);
    repository.commit();
    let unknown = reason(&repository.top, "nope").to_string();
    assert!(unknown.starts_with("--base: cannot resolve \"nope\" to a commit"), "{unknown}");
    assert!(!unknown.contains("shallow"), "{unknown}");

    let clone = outside.path().join("clone");
    let source = format!("file://{}", repository.top.display());
    repository.git(&["clone", "-q", "--depth", "1", &source, clone.to_str().unwrap()]);
    let hidden = reason(&clone, "HEAD~1").to_string();
    assert!(hidden.contains("git fetch --unshallow"), "{hidden}");
}
