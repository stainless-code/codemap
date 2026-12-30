//! Repositories in the project that its index doesn't have. Git names a clone or
//! a submodule in its lists, but nothing in it.

use std::path::Path;
use std::thread;

use codemap_text::js;
use rustc_hash::FxHashSet;

use crate::{Config, Included, git, paths};

/// A sentence that names them and says what to do, if there are any.
/// `known_to_git` is for a caller who has [`git::list_files`] already.
pub fn repositories_left_out(
    config: &Config,
    known_to_git: Option<&FxHashSet<String>>,
) -> Option<String> {
    const NAMED: usize = 3;
    let folders = find(config, known_to_git);
    let named = folders.iter().take(NAMED).map(String::as_str).collect::<Vec<_>>().join(", ");
    let start = match folders.len() {
        0 => return None,
        1 => format!("{named} is a repository of its own, so its files aren't in this index."),
        count => {
            let more = count.saturating_sub(NAMED);
            let more = if more > 0 { format!(" and {more} more") } else { String::new() };
            format!(
                "{named}{more} are repositories of their own, so their files aren't in this index."
            )
        }
    };
    let first = config.root.join(&folders[0]);
    Some(format!("{start} To ask there, run `codemap --root {}`.", first.display()))
}

/// Their folders. Not those that somebody ignores or excludes, that have no file
/// for an index, or that are worktrees of the same repository.
fn find(config: &Config, known_to_git: Option<&FxHashSet<String>>) -> Vec<String> {
    let root = &config.root;
    if git::find_top(root).is_none() {
        return Vec::new();
    }
    let clones = |files: &FxHashSet<String>| -> Vec<String> {
        files.iter().filter_map(|path| path.strip_suffix('/')).map(ToOwned::to_owned).collect()
    };
    let mut folders = thread::scope(|scope| {
        let submodules = scope.spawn(|| git::list_submodules(root));
        let mut found = known_to_git.map_or_else(
            || git::list_new_files(root).ok().flatten().as_ref().map_or_default(clones),
            clones,
        );
        found.extend(submodules.join().expect("asking Git doesn't panic"));
        found
    });
    folders.sort_unstable_by(|a, b| js::compare(a, b));
    let own = git::common_folder(root).map(|folder| paths::canonical(&folder));
    let included = Included::new(config);
    folders.retain(|folder| {
        let place = root.join(folder);
        !paths::is_excluded(folder, &config.exclude_dir_names)
            && is_checked_out(&place)
            && git::common_folder(&place).map(|folder| paths::canonical(&folder)) != own
            && has_file_for_index(config, &included, folder)
    });
    folders
}

/// Git makes an empty folder for a submodule that nobody has fetched.
fn is_checked_out(folder: &Path) -> bool {
    folder.join(".git").exists()
}

fn has_file_for_index(config: &Config, included: &Included, folder: &str) -> bool {
    let listed = git::list_files(&config.root.join(folder), &config.exclude_dir_names);
    let mut files = listed.ok().flatten().unwrap_or_default().into_iter();
    files.any(|path| included.takes(&format!("{folder}/{path}")))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::config::Overrides;

    fn run(folder: &Path, args: &[&str]) {
        let author =
            ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "protocol.file.allow=always"];
        let done = git::command(folder).args(author).args(args).output().unwrap();
        assert!(done.status.success(), "{done:?}");
    }

    fn repository(folder: &Path, file: &str) {
        fs::create_dir_all(folder).unwrap();
        fs::write(folder.join(file), "").unwrap();
        run(folder, &["init", "-q", "-b", "main"]);
    }

    #[test]
    fn repositories_that_git_does_not_look_into_are_named() {
        let folder = tempfile::tempdir().unwrap();
        let (root, library) = (folder.path().join("app"), folder.path().join("library"));
        repository(&library, "a.ts");
        run(&library, &["add", "-A"]);
        run(&library, &["commit", "-qm", "one"]);
        repository(&root, "a.ts");
        fs::write(root.join(".gitignore"), "ignored\n.codemap\n").unwrap();
        run(&root, &["add", "-A"]);
        run(&root, &["commit", "-qm", "one"]);
        let load = || {
            let state = root.join(".codemap");
            Config::load(&root, &state, None, &Overrides::default(), &mut |_| {}).unwrap()
        };
        assert_eq!(repositories_left_out(&load(), None), None);

        run(&root, &["worktree", "add", "-q", "same"]);
        for nothing in ["ignored/one", "node_modules/two"] {
            repository(&root.join(nothing), "a.ts");
        }
        repository(&root.join("pictures"), "a.png");
        assert_eq!(repositories_left_out(&load(), None), None);

        run(&root, &["submodule", "--quiet", "add", library.to_str().unwrap(), "lib.js"]);
        assert_eq!(
            repositories_left_out(&load(), None).unwrap(),
            format!(
                "lib.js is a repository of its own, so its files aren't in this index. To ask there, run `codemap --root {}`.",
                root.join("lib.js").display()
            )
        );
        for name in ["b/clone", "c", "d"] {
            repository(&root.join(name), "a.ts");
        }
        let config = load();
        let listed = git::list_files(&config.root, &[]).unwrap();
        let said = repositories_left_out(&config, None).unwrap();
        assert!(
            said.starts_with("b/clone, c, d and 1 more are repositories of their own"),
            "{said}"
        );
        assert_eq!(repositories_left_out(&config, listed.as_ref()), Some(said));
    }
}
