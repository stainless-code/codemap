//! What Git goes by, besides the files of the project: its settings, what it
//! ignores, and which commit is checked out.

use std::env;
use std::path::{Path, PathBuf};
use std::thread;

use codemap_disk::{doubt, exists, read_to_string};

use crate::git;

/// Looks at all of it, so that whoever notes it can see later whether something
/// of it has changed. That includes files that aren't there yet.
pub fn look_at_rules_of_git(folder: &Path) {
    let (Some(git_dir), Some(common)) =
        (git::folder_of_repository(folder), git::common_folder(folder))
    else {
        return;
    };
    for name in ["index", "config.worktree", "info/sparse-checkout", "reftable/tables.list"] {
        exists(&git_dir.join(name));
    }
    for name in ["config", "info/exclude", "packed-refs", "reftable/tables.list"] {
        exists(&common.join(name));
    }
    look_at_head(&git_dir, &common);
    let top = git::find_top(folder).unwrap_or_else(|| folder.to_owned());
    for above in folder.ancestors().take_while(|above| above.starts_with(&top)) {
        exists(&above.join(".gitignore"));
    }
    look_at_settings(folder, &top);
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

fn look_at_settings(folder: &Path, top: &Path) {
    let home = env::home_dir();
    let own = env::var_os("XDG_CONFIG_HOME").filter(|given| !given.is_empty()).map(PathBuf::from);
    let own = own.or_else(|| Some(home.as_ref()?.join(".config"))).map(|own| own.join("git"));
    let system = env::var_os("GIT_CONFIG_SYSTEM").map(PathBuf::from);
    let global = env::var_os("GIT_CONFIG_GLOBAL").map(PathBuf::from);
    let usual = [
        system,
        global,
        home.as_ref().map(|home| home.join(".gitconfig")),
        own.as_ref().map(|own| own.join("config")),
        own.map(|own| own.join("ignore")),
        Some(PathBuf::from("/etc/gitconfig")),
    ];
    for file in usual.into_iter().flatten() {
        exists(&file);
    }
    let [listed, place] = thread::scope(|scope| {
        let ask = |args: &'static [&'static str]| {
            scope.spawn(move || git::command(folder).args(args).output().ok())
        };
        let listed = ask(&["config", "--list", "--show-origin", "--includes", "-z"]);
        // Where a new file would count for everybody.
        let place = ask(&["var", "GIT_CONFIG_SYSTEM"]);
        [listed, place].map(|asked| asked.join().expect("asking Git doesn't panic"))
    });
    if let Some(place) = place {
        let place = String::from_utf8_lossy(&place.stdout).into_owned();
        place.split('\n').filter(|file| !file.is_empty()).for_each(|file| {
            exists(Path::new(file));
        });
    }
    let Some(listed) = listed.filter(|listed| listed.status.success()) else { return doubt() };
    let listed = String::from_utf8_lossy(&listed.stdout).into_owned();
    let mut parts = listed.split('\0');
    while let (Some(origin), Some(setting)) = (parts.next(), parts.next()) {
        let origin = origin.strip_prefix("file:").map(|file| folder.join(file));
        if let Some(origin) = &origin {
            exists(origin);
        }
        let (name, value) = setting.split_once('\n').unwrap_or((setting, ""));
        let is_include = name.starts_with("include") && name.rsplit('.').next() == Some("path");
        if !is_include && name != "core.excludesfile" {
            continue;
        }
        let beside = origin.as_deref().and_then(Path::parent).unwrap_or(folder);
        match (value.strip_prefix("~/"), &home) {
            (Some(rest), Some(home)) => drop(exists(&home.join(rest))),
            // Of another person, or in the folder of Git itself.
            _ if value.starts_with(['~', '%', ':']) => doubt(),
            _ if is_include => drop(exists(&beside.join(value))),
            _ => drop(exists(&top.join(value))),
        }
    }
}
