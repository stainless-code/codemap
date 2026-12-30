//! On a disk that ignores case, an import can spell a path differently than the
//! disk. On one that doesn't, that spelling is another file.

use std::path::{Path, PathBuf};
use std::rc::Rc;

use rustc_hash::{FxHashMap, FxHashSet};
use unicode_normalization::UnicodeNormalization;

use crate::memo::Memo;
use crate::paths::existing_real_path;

pub(crate) struct DiskSpelling {
    root: PathBuf,
    folders: Memo<String, Rc<Names>>,
    spelled: Memo<String, String>,
}

struct Names {
    exact: FxHashSet<String>,
    folded: FxHashMap<String, String>,
}

impl DiskSpelling {
    /// `None` on a disk that knows only one spelling.
    pub(crate) fn of(root: &Path) -> Option<Self> {
        ignores_case(root).then(|| Self {
            root: root.to_owned(),
            folders: Memo::default(),
            spelled: Memo::default(),
        })
    }

    pub(crate) fn spell(&self, path: &str) -> String {
        let (folder, name) = match path.rsplit_once('/') {
            Some((folder, name)) => (self.spelled.get(folder, || self.spell(folder)), name),
            None => (String::new(), path),
        };
        let names = self
            .folders
            .get(folder.as_str(), || Rc::new(Names::in_folder(&self.root.join(&folder))));
        let name = names.spell(name);
        if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") }
    }
}

impl Names {
    fn in_folder(folder: &Path) -> Self {
        let exact: FxHashSet<String> = names_in(folder).into_iter().collect();
        let folded = exact.iter().map(|name| (fold(name), name.clone())).collect();
        Self { exact, folded }
    }

    fn spell<'a>(&'a self, name: &'a str) -> &'a str {
        if self.exact.contains(name) {
            return name;
        }
        self.folded.get(&fold(name)).map_or(name, String::as_str)
    }
}

fn fold(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

fn names_in(folder: &Path) -> Vec<String> {
    let entries = folder.read_dir().into_iter().flatten().flatten();
    entries.map(|entry| entry.file_name().to_string_lossy().into_owned()).collect()
}

/// One name of the project tells: is it there in the other case too?
fn ignores_case(root: &Path) -> bool {
    let names = names_in(root);
    let entries: FxHashSet<&String> = names.iter().collect();
    for name in &names {
        let upper = name.to_uppercase();
        let other = if *name == upper { name.to_lowercase() } else { upper };
        // Two entries can be links to one file.
        if other == *name || entries.contains(&other) {
            continue;
        }
        if let Some(real) = existing_real_path(&root.join(name)) {
            return existing_real_path(&root.join(other)) == Some(real);
        }
    }
    false
}
