//! What Git says about files that aren't there.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;

use codemap_project::git::{self, Past, pasts_of};

fn run(folder: &Path, args: &[&str]) {
    let settings = ["user.name=a", "user.email=a@b", "protocol.file.allow=always"];
    let settings = settings.iter().flat_map(|setting| ["-c", setting]);
    let done = git::command(folder).args(settings).args(args).output().unwrap();
    assert!(done.status.success(), "{args:?}: {done:?}");
}

fn commit(folder: &Path) {
    run(folder, &["add", "-A"]);
    run(folder, &["commit", "-qm", "change"]);
}

fn write(folder: &Path, path: &str) {
    let path = folder.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, "").unwrap();
}

/// Makes the files, and deletes them again.
fn had(folder: &Path, paths: &[&str]) {
    for path in paths {
        write(folder, path);
    }
    commit(folder);
    for path in paths {
        fs::remove_file(folder.join(path)).unwrap();
    }
    commit(folder);
}

/// Each path alone gets the same answer as all together.
fn check(folder: &Path, expected: &[(&str, Past)]) {
    let paths: Vec<&str> = expected.iter().map(|(path, _)| *path).collect();
    let pasts = pasts_of(folder, &paths);
    let found: Vec<_> = paths.iter().copied().zip(pasts).collect();
    assert_eq!(found, expected);
    for (path, past) in expected {
        assert_eq!(pasts_of(folder, &[path]), [*past], "{path}");
    }
}

#[test]
fn git_knows_every_file_that_was_there() {
    use Past::{Known, Unclear, Unknown};
    let folder = tempfile::tempdir().unwrap();
    let (root, library) = (folder.path().join("app"), folder.path().join("library"));
    for repository in [&root, &library] {
        fs::create_dir(repository).unwrap();
        run(repository, &["init", "-q", "-b", "main"]);
        write(repository, "here.ts");
    }
    check(&root, &[("here.ts", Known), ("gone.ts", Unclear)]);
    commit(&library);
    run(&root, &["submodule", "--quiet", "add", library.to_str().unwrap(), "library"]);
    let mut names = vec!["gone.ts", "año.ts", "[id]/(a)/b.ts", "old/deep/a.ts", "app/a.ts"];
    // Windows has no such names.
    if cfg!(not(windows)) {
        names.extend(["[id]/(a)/*.ts", ":top.ts", "a\tb.ts", "a\nb.ts", "say \"hi\".ts"]);
    }
    had(&root, &names);

    run(&root, &["checkout", "-qb", "side"]);
    had(&root, &["side.ts"]);
    run(&root, &["checkout", "-q", "main"]);
    write(&root, "packages/one/a.ts");
    commit(&root);
    run(&root, &["merge", "-q", "--no-ff", "--no-commit", "side"]);
    write(&root, "merge.ts");
    commit(&root);
    fs::remove_file(root.join("merge.ts")).unwrap();
    // People can set these, and the answer stays the same.
    for setting in ["diff.relative", "log.showSignature"] {
        run(&root, &["config", setting, "true"]);
    }
    run(&root, &["config", "log.showRoot", "false"]);

    let mut expected: Vec<_> = names.into_iter().map(|name| (name, Known)).collect();
    expected.extend([
        ("side.ts", Known),
        ("merge.ts", Known),
        ("old", Known),
        ("old/deep", Known),
        ("never.ts", Unknown),
        ("old/deep/b.ts", Unknown),
        ("ol", Unknown),
        ("?one.ts", Unknown),
        ("../gone.ts", Unknown),
        ("library/gone.ts", Unclear),
    ]);
    check(&root, &expected);
    let package = root.join("packages/one");
    check(
        &package,
        &[
            ("gone.ts", Known),
            ("../../side.ts", Known),
            ("packages/one/a.ts", Known),
            ("b.ts", Unknown),
            ("packages/one/b.ts", Unknown),
        ],
    );
    // So many are looked for in another way.
    let never: Vec<String> = (0..300).map(|index| format!("never/{index}.ts")).collect();
    let paths = expected.iter().map(|(path, _)| *path).chain(never.iter().map(String::as_str));
    let pasts = expected.iter().map(|(_, past)| *past).chain(never.iter().map(|_| Unknown));
    assert_eq!(pasts_of(&root, &paths.collect::<Vec<_>>()), pasts.collect::<Vec<_>>());
    assert_eq!(pasts_of(&root, &[]), []);

    // Git refuses to look at all branches.
    let broken = "1234567890123456789012345678901234567890\n";
    fs::write(root.join(".git/refs/heads/broken"), broken).unwrap();
    check(&root, &[("here.ts", Known), ("never.ts", Unclear), ("gone.ts", Unclear)]);
    assert_eq!(pasts_of(folder.path(), &["a.ts"]), [Unclear]);
}
