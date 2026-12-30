use std::cell::RefCell;
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use rustc_hash::{FxHashMap, FxHashSet};
use unicode_normalization::UnicodeNormalization;

/// The same for two spellings that such a disk takes for one name.
pub fn fold(path: &str) -> String {
    path.nfc().collect::<String>().to_lowercase()
}

/// On a disk that ignores case, Git can spell a path differently than the disk.
/// Folders are read once: create a new one for each run.
#[derive(Debug)]
pub struct DiskSpelling {
    root: PathBuf,
    folders: RefCell<FxHashMap<String, Rc<Names>>>,
}

#[derive(Debug)]
struct Names {
    exact: FxHashSet<String>,
    folded: FxHashMap<String, String>,
}

impl DiskSpelling {
    /// Nothing on a disk where another spelling is another file.
    pub fn of(root: &Path) -> Option<Self> {
        let names = read_names(root);
        ignores_case(root, &names)
            .then(|| Self { root: root.to_owned(), folders: RefCell::default() })
    }

    /// The path as the disk spells it.
    pub fn spell(&self, path: &str) -> String {
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
        let folder = if folder.is_empty() { String::new() } else { self.spell(folder) };
        let names = self.names_in(&folder);
        let name = if names.exact.contains(name) {
            name
        } else {
            names.folded.get(&fold(name)).map_or(name, String::as_str)
        };
        if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") }
    }

    fn names_in(&self, folder: &str) -> Rc<Names> {
        if let Some(names) = self.folders.borrow().get(folder) {
            return Rc::clone(names);
        }
        let names = read_names(&self.root.join(folder));
        let folded = names.iter().map(|name| (fold(name), name.clone())).collect();
        let names = Rc::new(Names { exact: names.into_iter().collect(), folded });
        self.folders.borrow_mut().insert(folder.to_owned(), Rc::clone(&names));
        names
    }
}

fn read_names(folder: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(folder) else { return Vec::new() };
    entries.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect()
}

fn ignores_case(root: &Path, names: &[String]) -> bool {
    for name in names {
        let upper = name.to_uppercase();
        let other = if *name == upper { name.to_lowercase() } else { upper };
        if other == *name || names.contains(&other) {
            continue;
        }
        let Ok(real) = fs::canonicalize(root.join(name)) else { continue };
        return fs::canonicalize(root.join(other)).is_ok_and(|same| same == real);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spells_a_path_as_the_disk_does() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        fs::create_dir(root.join("SRC")).unwrap();
        fs::write(root.join("SRC/a.ts"), "").unwrap();
        // Such a disk is the usual one on macOS and Windows.
        let Some(spelling) = DiskSpelling::of(root) else { return };
        assert_eq!(spelling.spell("src/A.ts"), "SRC/a.ts");
        assert_eq!(spelling.spell("src/new.ts"), "SRC/new.ts");

        fs::rename(root.join("SRC"), root.join("Src")).unwrap();
        assert_eq!(spelling.spell("src/a.ts"), "SRC/a.ts", "one run sees one state");
        assert_eq!(DiskSpelling::of(root).unwrap().spell("src/a.ts"), "Src/a.ts");
    }
}
