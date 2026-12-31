//! What each language beside JavaScript says about its modules. Whoever asks
//! where an import leads goes through this, and no language knows of another.

use rusqlite::Connection;

use crate::go::what_counts;
use crate::python::{is_python, layout_as_text};
use crate::rust::RUST;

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

    /// Where `module` leads in this file, as the file names it.
    fn find(&self, file: &str, module: &str) -> Target;

    /// Whether the file `path` would be the module if it were there.
    fn could_be_in(&self, file: &str, module: &str, path: &str) -> bool;

    /// The folders where a new file could change an answer that leads to no file.
    fn folders_of(&self, file: &str, module: &str) -> Vec<String>;

    /// The folders where the full name of a module begins for this file, the first one
    /// first. Empty if a text can't name a module this way.
    fn starts(&self, file: &str) -> Vec<String> {
        let _ = file;
        Vec::new()
    }

    /// Reads from the index what the sources themselves say about modules, such as
    /// a `sys.path.append` in Python, once the rows of all files are there.
    ///
    /// Gives it as a text. If that is another one than in the last run, imports can
    /// lead elsewhere in files that nobody has read again.
    fn learn(&self, db: &Connection) -> rusqlite::Result<String> {
        let _ = db;
        Ok(String::new())
    }

    /// The modules as they were. An import can lead to no file as before, but for
    /// another reason: a name was a package, and is a folder of the project now.
    ///
    /// None, if that can't happen without a change in a manifest.
    fn before(&self, earlier: &Earlier) -> Option<Box<dyn LanguageModules>> {
        let _ = earlier;
        None
    }

    /// Writes edges that no import stands for into `dependencies`, such as those
    /// between the files of one package in Go. Those of imports are there already,
    /// but not with [`Language::resolves_while_reading`].
    ///
    /// `files` were read or linked again, or are gone. None: all are new.
    fn write_edges(&self, db: &Connection, files: Option<&[String]>) -> rusqlite::Result<()> {
        let _ = (db, files);
        Ok(())
    }
}

/// How a project was before an update.
#[derive(Clone, Copy, Debug)]
pub struct Earlier<'a> {
    /// Files that weren't there.
    pub came: &'a [&'a str],
    /// Files that were there.
    pub gone: &'a [&'a str],
    /// What [`LanguageModules::learn`] gave then.
    pub said: &'a str,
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
    /// compare.
    pub what_counts: fn(path: &str, text: &str) -> String,
    /// Whether `imports.resolved_path` is written with the other rows of a file,
    /// because more than the name of a module decides it. Nobody changes it later:
    /// such a file has to be read again if it is another one.
    pub resolves_while_reading: bool,
    /// Whether whoever links the names writes all edges into `dependencies`: a name can
    /// lead to another file than the import that brings it.
    pub has_edges_from_names: bool,
}

pub static PYTHON: Language = Language {
    name: "python",
    has: is_python,
    is_manifest: codemap_text::is_python_manifest,
    what_counts: layout_as_text,
    resolves_while_reading: false,
    has_edges_from_names: false,
};

pub static GO: Language = Language {
    name: "go",
    has: |path| codemap_text::has_go_ending(path),
    is_manifest: codemap_text::is_go_manifest,
    what_counts: |_, text| what_counts(text),
    // The names that a file uses decide which files of a package it needs.
    resolves_while_reading: true,
    has_edges_from_names: false,
};

pub static JAVA: Language = Language {
    name: "java",
    has: |path| codemap_text::has_java_ending(path),
    is_manifest: |_| false,
    what_counts: |_, _| String::new(),
    resolves_while_reading: false,
    has_edges_from_names: false,
};

/// All of them, whatever a project asks for.
pub(crate) static LANGUAGES: [&Language; 4] = [&PYTHON, &GO, &RUST, &JAVA];

impl PartialEq for Language {
    fn eq(&self, other: &Self) -> bool {
        self.name == other.name
    }
}
