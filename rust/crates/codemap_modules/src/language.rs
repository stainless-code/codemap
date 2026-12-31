//! What each language beside JavaScript says about its modules. Whoever asks
//! where an import leads goes through this, and no language knows of another.

use rusqlite::Connection;

use crate::python::{is_python, layout_as_text};

/// Where an import leads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// Of the project, relative to its root.
    File(String),
    /// A folder of the project that has no code of its own, such as a package in
    /// Python without an `__init__.py`.
    Folder,
    StandardLibrary,
    /// Nothing in the project has the name, so it is installed.
    Package,
    /// It should be in the project, and isn't there.
    Missing,
}

impl Target {
    pub fn into_file(self) -> Option<String> {
        if let Self::File(path) = self { Some(path) } else { None }
    }
}

/// The modules of one language in a project. It remembers what it read from the
/// disk, so each run needs a new one. Several threads can ask it.
pub trait LanguageModules: Send + Sync {
    fn language(&self) -> &'static Language;

    /// Where `module` leads in this file, as the file names it. `names` are what
    /// it takes from there, with [`Language::goes_by_names`]. They are empty if
    /// somebody asks about the module as a whole.
    fn find(&self, file: &str, module: &str, names: &[String]) -> Target;

    /// Whether the file `path` would be the module if it were there.
    fn could_be_in(&self, file: &str, module: &str, path: &str) -> bool;

    /// The folders where a new file could change an answer that leads to no file.
    fn folders_of(&self, file: &str, module: &str) -> Vec<String>;

    /// Reads from the index what the sources themselves say about modules, such as
    /// a `sys.path.append` in Python, once the rows of all files are there.
    ///
    /// Gives it as a text. If that is another one than in the last run, imports can
    /// lead elsewhere in files that nobody has read again.
    fn learn(&self, db: &Connection) -> rusqlite::Result<String> {
        let _ = db;
        Ok(String::new())
    }

    /// Writes edges that no import stands for into `dependencies`, such as those
    /// between the files of one package in Go. All others are there already.
    ///
    /// `files` were read or linked again, or are gone. None: all are new.
    fn write_edges(&self, db: &Connection, files: Option<&[String]>) -> rusqlite::Result<()> {
        let _ = (db, files);
        Ok(())
    }
}

/// What is known of a language before anybody reads a project.
#[derive(Debug)]
pub struct Language {
    /// As in `files.language`.
    pub name: &'static str,
    /// Whether it says where the imports of a file lead. By the name of the file
    /// alone, because it may be gone.
    pub has: fn(path: &str) -> bool,
    /// Files such as `pyproject.toml`, which say where modules are.
    pub is_manifest: fn(path: &str) -> bool,
    /// The part of a manifest that decides where imports lead, as a text to
    /// compare. Gets the name of the file and its text.
    pub what_counts: fn(name: &str, text: &str) -> String,
    /// Whether the names of an import decide which file it leads to, because a
    /// module can have several.
    pub goes_by_names: bool,
}

pub static PYTHON: Language = Language {
    name: "python",
    has: is_python,
    is_manifest: codemap_text::is_python_manifest,
    what_counts: layout_as_text,
    goes_by_names: false,
};

/// All of them, whatever a project asks for.
pub(crate) static LANGUAGES: [&Language; 1] = [&PYTHON];

impl PartialEq for Language {
    fn eq(&self, other: &Self) -> bool {
        self.name == other.name
    }
}
