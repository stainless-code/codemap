//! What rings the bell on this system, and what doesn't.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use codemap_project::config::Overrides;
use codemap_project::{Config, paths};
use codemap_watch::{Bell, Pace, Watcher, watch};
use tempfile::TempDir;

const PACE: Pace = Pace { quiet: Duration::from_millis(150), longest: Duration::from_secs(2) };

fn git(folder: &Path, args: &[&str]) {
    let author = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
    let done = Command::new("git").current_dir(folder).args(author).args(args).output().unwrap();
    assert!(done.status.success(), "{done:?}");
}

struct Project {
    folder: TempDir,
    root: PathBuf,
    bell: Arc<Bell>,
    watcher: Option<Watcher>,
}

impl Project {
    /// `below` is the folder of the project in its repository.
    fn new(below: &str) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let top = paths::canonical(folder.path());
        let bell = Arc::new(Bell::default());
        let project = Self { root: top.join(below), folder, bell, watcher: None };
        project.write("src/lib/a.ts", "export const a = 1;\n");
        project.write("node_modules/x/index.js", "1");
        project.write("generated/deep/g.ts", "1");
        project.write(".codemap/recipes/mine.sql", "SELECT 1");
        fs::write(top.join(".gitignore"), "node_modules/\ngenerated/\n.codemap/\n").unwrap();
        git(&top, &["init", "-q", "-b", "main"]);
        git(&top, &["add", "-A"]);
        git(&top, &["commit", "-qm", "one"]);
        project
    }

    fn watched(below: &str) -> Self {
        let mut project = Self::new(below);
        project.watcher = Some(project.watch());
        project
    }

    fn watch(&self) -> Watcher {
        let state_dir = self.root.join(".codemap");
        let config =
            Config::load(&self.root, &state_dir, None, &Overrides::default(), &mut |_| {}).unwrap();
        let watcher = watch(&config, &self.bell).unwrap();
        // macOS also reports what happened just before.
        thread::sleep(Duration::from_millis(500));
        self.settle();
        watcher
    }

    fn settle(&self) {
        while self.bell.pending().1 {
            self.bell.wait(PACE, || false).unwrap();
            thread::sleep(PACE.quiet);
        }
    }

    fn path(&self, path: &str) -> PathBuf {
        self.root.join(path)
    }

    fn write(&self, path: &str, text: &str) {
        fs::create_dir_all(self.path(path).parent().unwrap()).unwrap();
        fs::write(self.path(path), text).unwrap();
    }

    fn rings(&self, what: &str) {
        let end = Instant::now() + Duration::from_secs(10);
        while !self.bell.pending().1 {
            assert!(Instant::now() < end, "no ring: {what}");
            thread::sleep(Duration::from_millis(5));
        }
        self.settle();
    }

    fn stays_quiet(&self, what: &str) {
        thread::sleep(Duration::from_millis(700));
        assert_eq!(self.bell.pending(), (0, false), "{what}");
    }
}

#[test]
fn rings_when_a_file_changes() {
    let project = Project::watched("");
    let path = |path| project.path(path);
    project.write("src/lib/a.ts", "export const b = 1;\n");
    project.rings("an edit");
    project.write("src/new.ts", "");
    project.rings("a new file");
    project.write("src/new.ts.tmp", "1");
    fs::rename(path("src/new.ts.tmp"), path("src/new.ts")).unwrap();
    project.rings("a file that replaces another one");
    fs::remove_file(path("src/new.ts")).unwrap();
    project.rings("a deleted file");
    fs::rename(path("src/lib"), path("moved")).unwrap();
    project.rings("a moved folder");
    project.write("moved/a.ts", "export const c = 1;\n");
    project.rings("an edit in a moved folder");
    fs::remove_dir_all(path("moved")).unwrap();
    project.rings("a deleted folder");
    project.write(".codemap/config.json", "{}");
    project.rings("a config");
}

#[test]
fn rings_for_everything_in_new_folders() {
    let project = Project::watched("");
    for round in 0..20 {
        project.write(&format!("new{round}/b/c/d.ts"), "1");
        project.rings("a file in new folders");
        project.write(&format!("new{round}/b/c/d.ts"), "2");
        project.rings("an edit in a new folder");
    }
}

#[test]
fn stays_quiet_when_nothing_can_matter() {
    let project = Project::watched("");
    for round in 0..50 {
        project.write(&format!("node_modules/x{round}/index.js"), "1");
    }
    project.write(".codemap/index.db-wal", "1");
    project.write(".codemap/recipes/mine.sql", "SELECT 2");
    git(&project.root, &["hash-object", "-w", ".gitignore"]);
    project.stays_quiet("packages, our own files and the objects of Git");
}

#[test]
fn rings_for_git_and_its_rules() {
    let project = Project::watched("");
    git(&project.root, &["checkout", "-qb", "other"]);
    project.rings("another branch");
    project.write("src/b.ts", "1");
    project.rings("a new file");
    git(&project.root, &["add", "src/b.ts"]);
    project.rings("a file that Git tracks from now on");
    project.write(".gitignore", "node_modules/\n.codemap/\n");
    project.rings("other rules");
    project.write("generated/deep/g.ts", "2");
    project.rings("a file that isn't ignored any more");
}

#[test]
fn a_project_in_a_folder_of_a_repository() {
    let project = Project::watched("app");
    let top = paths::canonical(project.folder.path());
    fs::write(top.join(".gitignore"), "node_modules/\n").unwrap();
    project.rings("the rules above the project");
    fs::write(top.join("tsconfig.json"), "{}").unwrap();
    project.rings("a tsconfig above the project");
    git(&top, &["commit", "-qam", "two"]);
    project.rings("a commit");
    fs::create_dir(top.join("other")).unwrap();
    fs::write(top.join("other/a.ts"), "1").unwrap();
    project.stays_quiet("another project");
}

#[test]
fn a_second_working_tree() {
    let project = Project::new("");
    let other = tempfile::tempdir().unwrap();
    let root = paths::canonical(other.path()).join("tree");
    git(&project.root, &["worktree", "add", "-q", root.to_str().unwrap(), "-b", "tree"]);
    let bell = Arc::new(Bell::default());
    let mut tree = Project { root, folder: other, bell, watcher: None };
    tree.watcher = Some(tree.watch());
    git(&tree.root, &["commit", "-qm", "two", "--allow-empty"]);
    tree.rings("a commit, whose files are elsewhere");
    git(&project.root, &["commit", "-qm", "three", "--allow-empty"]);
    tree.stays_quiet("a commit in the first tree");
}

#[test]
fn whoever_deletes_the_index_does_not_end_it() {
    let project = Project::watched("");
    fs::remove_dir_all(project.path(".codemap")).unwrap();
    thread::sleep(Duration::from_millis(500));
    project.settle();
    project.write("src/lib/a.ts", "export const a = 2;\n");
    project.rings("an edit");
}

#[test]
fn learns_what_git_ignores() {
    let project = Project::new("");
    let watcher = project.watch();
    project.write(".git/info/exclude", "*.log\n");
    project.write("src/lib/a.log", "1");
    project.rings("a file that Git ignores");
    watcher.learn_what_is_ignored();
    for round in 0..5 {
        project.write("src/lib/a.log", "2");
        project.write(&format!("generated/deep/{round}.ts"), "1");
    }
    project.stays_quiet("ignored files");
    project.write("src/lib/a.ts", "2");
    project.rings("a file beside them");
    project.write("generated/tracked.ts", "1");
    git(&project.root, &["add", "-f", "generated/tracked.ts"]);
    project.rings("a file that Git tracks all the same");
    project.write("src/lib/a.log", "3");
    project.rings("a file of which nobody knows any more that it is ignored");
    watcher.learn_what_is_ignored();
    project.write("generated/tracked.ts", "2");
    #[cfg(not(target_os = "linux"))]
    project.rings("an edit of that file");
}

/// Linux allows a certain number of them.
#[cfg(target_os = "linux")]
#[test]
fn ignored_folders_are_not_watched() {
    let mut project = Project::new("");
    for round in 0..300 {
        project.write(&format!("generated/more{round}/g.ts"), "1");
    }
    project.watcher = Some(project.watch());
    project.write("generated/deep/g.ts", "2");
    fs::create_dir(project.path("dist")).unwrap();
    fs::remove_dir(project.path("dist")).unwrap();
    project.rings("a folder that Git doesn't ignore");
    project.write("generated/new/deeper/g.ts", "2");
    project.stays_quiet("ignored folders");
    // The root, src, src/lib, .codemap, .git, logs
    assert_eq!(watched_folders(&project.root), 6);
}

#[cfg(target_os = "linux")]
fn watched_folders(root: &Path) -> usize {
    use std::os::unix::fs::MetadataExt;

    let own = format!(" ino:{:x} ", fs::metadata(root).unwrap().ino());
    let watchers = fs::read_dir("/proc/self/fdinfo").unwrap().flatten();
    let mut watchers = watchers.filter_map(|entry| fs::read_to_string(entry.path()).ok());
    // Other tests watch too.
    let own = watchers.find(|info| info.contains(&own));
    own.map_or(0, |info| info.matches("inotify wd:").count())
}

#[test]
fn a_watcher_that_is_dropped_gives_everything_back() {
    let mut project = Project::watched("");
    project.write("src/b.ts", "1");
    project.rings("a new file");
    #[cfg(target_os = "linux")]
    assert_ne!(watched_folders(&project.root), 0);
    drop(project.watcher.take());
    #[cfg(target_os = "linux")]
    {
        let end = Instant::now() + Duration::from_secs(10);
        while watched_folders(&project.root) > 0 {
            assert!(Instant::now() < end, "it still watches");
            thread::sleep(Duration::from_millis(5));
        }
    }
    project.write("src/b.ts", "2");
    project.stays_quiet("a project that nobody watches");
}
