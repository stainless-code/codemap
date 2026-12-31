//! What Git goes by, besides the files of the project: its settings, what it
//! ignores, and which commit is checked out.

use std::env;
use std::path::{Path, PathBuf};

use codemap_disk::{doubt, exists, is_null_on_windows, read_to_string, stays_still};

use crate::git;

/// Looks at the files that everybody has, also at those that aren't there yet.
///
/// Whoever notes it can see later whether something has changed. Call it before Git
/// works and after it, so that none of them came or went meanwhile.
pub fn look_at_files_of_git(folder: &Path) {
    let (Some(git_dir), Some(common)) =
        (git::folder_of_repository(folder), git::common_folder(folder))
    else {
        return;
    };
    if git::is_only_named(folder) {
        doubt();
    }
    for name in ["index", "config.worktree", "info/sparse-checkout", "reftable/tables.list"] {
        exists(&git_dir.join(name));
    }
    for name in ["config", "info/exclude", "packed-refs", "reftable/tables.list"] {
        exists(&common.join(name));
    }
    look_at_head(&git_dir, &common);
    let top = git::find_top(folder).unwrap_or_else(|| folder.to_owned());
    for above in folder.ancestors().take_while(|above| above.starts_with(&top)) {
        look_for(&above.join(".gitignore"));
    }
    for file in usual_settings() {
        // It counts from the folder that Git starts in, and not from ours.
        if file.is_relative() && !is_null_on_windows(&file) {
            doubt();
        }
        look_for(&file);
    }
}

/// Git reads it while we don't look, and it could come and go in that time. That
/// changes the folder. Later, only the file counts: in a home folder, names come and
/// go all day.
fn look_for(file: &Path) {
    if !is_null_on_windows(file) && !exists(file) {
        file.ancestors().skip(1).find(|folder| stays_still(folder));
    }
}

fn usual_settings() -> Vec<PathBuf> {
    let given = |name| env::var_os(name).filter(|given| !given.is_empty()).map(PathBuf::from);
    let home = env::home_dir();
    let own = given("XDG_CONFIG_HOME").or_else(|| Some(home.as_ref()?.join(".config")));
    let own = own.map(|own| own.join("git"));
    let usual = [
        given("GIT_CONFIG_SYSTEM"),
        given("GIT_CONFIG_GLOBAL"),
        home.map(|home| home.join(".gitconfig")),
        own.as_ref().map(|own| own.join("config")),
        own.map(|own| own.join("ignore")),
        Some(PathBuf::from("/etc/gitconfig")),
    ];
    usual.into_iter().flatten().collect()
}

/// `HEAD`, and the branch that it names.
fn look_at_head(git_dir: &Path, common: &Path) {
    let mut names = vec!["HEAD".to_owned()];
    // A branch can stand for another one.
    for _ in 0..5 {
        let Some(name) = names.pop() else { return };
        for file in [git_dir.join(&name), common.join(&name)] {
            let text = read_to_string(&file).unwrap_or_default();
            names.extend(text.strip_prefix("ref: ").map(|name| name.trim_ascii().to_owned()));
        }
    }
    doubt();
}

/// The settings that only Git can name: those of this installation, and what the
/// others include. Gives the files on which that depends, or nothing if nobody can say.
pub fn look_at_settings_of_git(folder: &Path) -> Option<Vec<PathBuf>> {
    let files = find_settings_of_git(folder);
    match &files {
        Some(files) => look_at_known_settings(files),
        None => doubt(),
    }
    files
}

/// The same for files that Git has named before. As long as they are as they were, it
/// would name the same.
pub fn look_at_known_settings(files: &[PathBuf]) {
    for file in files {
        look_for(file);
    }
}

fn find_settings_of_git(folder: &Path) -> Option<Vec<PathBuf>> {
    let Some(git_dir) = git::folder_of_repository(folder) else { return Some(Vec::new()) };
    let top = git::find_top(folder).unwrap_or_else(|| folder.to_owned());
    let home = env::home_dir();
    let ask = |args: &[&str]| git::command(folder).args(args).output().ok();
    let (listed, place) = codemap_disk::both(
        || ask(&["config", "--list", "--show-origin", "--includes", "-z"]),
        // Where a new file would count for everybody.
        || ask(&["var", "GIT_CONFIG_SYSTEM"]),
    );
    // What is included can depend on the branch.
    let mut files = vec![git_dir.join("HEAD")];
    if let Some(place) = place {
        let place = String::from_utf8_lossy(&place.stdout).into_owned();
        files.extend(place.split('\n').filter(|file| !file.is_empty()).map(PathBuf::from));
    }
    let listed = listed.filter(|listed| listed.status.success())?;
    let listed = String::from_utf8_lossy(&listed.stdout).into_owned();
    let mut parts = listed.split('\0');
    while let (Some(origin), Some(setting)) = (parts.next(), parts.next()) {
        // Git names those of the repository from its top.
        let origin = origin.strip_prefix("file:").map(|file| top.join(file));
        files.extend(origin.clone());
        let (name, value) = setting.split_once('\n').unwrap_or((setting, ""));
        let is_include = name.starts_with("include") && name.rsplit('.').next() == Some("path");
        if !is_include && name != "core.excludesfile" || is_null_on_windows(Path::new(value)) {
            continue;
        }
        let beside = origin.as_deref().and_then(Path::parent).unwrap_or(folder);
        files.push(match (value.strip_prefix("~/"), &home) {
            (Some(rest), Some(home)) => home.join(rest),
            // Of another person, or in the folder of Git itself.
            _ if value.starts_with(['~', '%', ':']) => return None,
            _ if is_include => beside.join(value),
            _ => top.join(value),
        });
    }
    files.sort_unstable();
    files.dedup();
    Some(files)
}

#[cfg(unix)]
#[cfg(test)]
mod tests {
    use std::time::Duration;
    use std::{fs, thread};

    use codemap_disk::{Clock, Remembered, noting};

    use super::*;

    #[test]
    fn a_file_that_comes_and_goes_meanwhile_leaves_a_doubt() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("there/not/ignore");
        fs::create_dir(folder.path().join("there")).unwrap();
        let look = |meanwhile: &dyn Fn()| {
            thread::sleep(Duration::from_millis(20));
            let clock = Clock::read(&folder.path().join("clock")).unwrap();
            let ((), notes) = noting(|| {
                look_for(&file);
                meanwhile();
                look_for(&file);
            });
            Remembered::of(notes, clock)
        };
        let remembered = look(&|| {}).unwrap();
        fs::write(folder.path().join("there/other"), "").unwrap();
        assert!(remembered.is_same(), "another file in the folder");
        let is_unsure = look(&|| {
            fs::create_dir(file.parent().unwrap()).unwrap();
            fs::write(&file, "*\n").unwrap();
            fs::remove_dir_all(file.parent().unwrap()).unwrap();
        });
        assert!(is_unsure.is_none());
        fs::create_dir(file.parent().unwrap()).unwrap();
        fs::write(&file, "").unwrap();
        assert!(!remembered.is_same(), "it is there now");
    }
}
