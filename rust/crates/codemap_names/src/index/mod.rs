mod exports;
mod fixtures;
mod globals;
mod imports;
mod links;
mod python;
mod quoted;
mod resolve;
mod scopes;
mod symbols;

use std::cell::RefCell;
use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::FxHashSet;

pub(crate) use self::exports::{Exports, Modules};
pub(crate) use self::fixtures::Asking;
use self::fixtures::Fixtures;
use self::globals::Globals;
pub(crate) use self::imports::{Import, Imports};
pub(crate) use self::links::Links;
pub(crate) use self::python::{Python, Thing};
use self::quoted::QuotedModules;
pub(crate) use self::resolve::{Binding, Need, Site, Space};
pub(crate) use self::scopes::{Group, Scopes, is_global_augmentation, is_quoted_module};
pub(crate) use self::symbols::{Form, Kind, Symbol, Symbols};
use crate::sql::Chosen;
use crate::texts::{File, Texts};

/// What the files declare, import and export.
///
/// An update needs only a few of them, but nobody knows which before the names
/// are followed. So an index can start empty and note who is asked for:
/// [`Self::missing`] gives them, [`Self::add`] loads them, and then the same
/// question is asked again.
pub(crate) struct Index {
    pub(crate) symbols: Symbols,
    pub(crate) scopes: Scopes,
    pub(crate) imports: Imports,
    pub(crate) exports: Exports,
    pub(crate) links: Links,
    pub(crate) python: Python,
    fixtures: Fixtures,
    quoted: QuotedModules,
    globals: Globals,
    loaded: Rc<Loaded>,
}

/// Which files are in an index.
struct Loaded {
    is_whole: bool,
    files: RefCell<FxHashSet<File>>,
    missing: RefCell<FxHashSet<File>>,
}

impl Loaded {
    /// Everybody who looks into a file says so.
    fn look(&self, file: File) {
        if !self.is_whole && !self.files.borrow().contains(&file) {
            self.missing.borrow_mut().insert(file);
        }
    }

    /// Whether an answer may change once more files are loaded.
    fn is_missing_any(&self) -> bool {
        !self.is_whole && !self.missing.borrow().is_empty()
    }
}

impl Index {
    pub(crate) fn load(db: &Connection, texts: &mut Texts) -> rusqlite::Result<Self> {
        let mut index = Self::with(true, db, texts)?;
        index.read(db, texts, &Chosen::ALL)?;
        Ok(index)
    }

    pub(crate) fn empty(db: &Connection, texts: &mut Texts) -> rusqlite::Result<Self> {
        Self::with(false, db, texts)
    }

    fn with(is_whole: bool, db: &Connection, texts: &mut Texts) -> rusqlite::Result<Self> {
        let loaded =
            Rc::new(Loaded { is_whole, files: RefCell::default(), missing: RefCell::default() });
        Ok(Self {
            symbols: Symbols::new(&loaded),
            scopes: Scopes::new(&loaded),
            imports: Imports::new(&loaded),
            exports: Exports::new(&loaded),
            links: Links::new(&loaded),
            python: Python::new(texts, &loaded),
            fixtures: Fixtures::default(),
            quoted: QuotedModules::new(db, &loaded)?,
            globals: Globals::new(texts),
            loaded,
        })
    }

    fn read(&mut self, db: &Connection, texts: &mut Texts, files: &Chosen) -> rusqlite::Result<()> {
        self.symbols.read(db, texts, files)?;
        self.scopes.read(db, texts, files)?;
        self.imports.read(db, texts, files)?;
        self.exports.read(db, texts, files)?;
        self.links.read(db, texts, files)?;
        self.quoted.read(db, texts, files)?;
        self.python.read(db, texts, files)?;
        if self.python.is_empty() { Ok(()) } else { self.fixtures.read(db, texts, files) }
    }

    /// Files that were asked for since the last time and aren't loaded.
    pub(crate) fn missing(&self) -> FxHashSet<File> {
        if self.loaded.is_whole { FxHashSet::default() } else { self.loaded.missing.take() }
    }

    pub(crate) fn add(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &FxHashSet<File>,
    ) -> rusqlite::Result<()> {
        let new: Vec<File> = {
            let mut loaded = self.loaded.files.borrow_mut();
            files.iter().copied().filter(|&file| loaded.insert(file)).collect()
        };
        if new.is_empty() {
            return Ok(());
        }
        let chosen = Chosen::only(new.iter().map(|&file| texts.path(file)));
        self.read(db, texts, &chosen)
    }

    /// Asks a question for each file. If it needs files that aren't loaded, they
    /// are added, and it is asked again. Only an answer that needed nothing else
    /// is written.
    pub(crate) fn until_known<T>(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &[String],
        mut ask: impl FnMut(&Self, &mut Texts, File) -> rusqlite::Result<T>,
        mut write: impl FnMut(T) -> rusqlite::Result<()>,
    ) -> rusqlite::Result<()> {
        let mut open: Vec<File> = files.iter().map(|path| texts.file(path)).collect();
        while !open.is_empty() {
            let mut missing = FxHashSet::default();
            let mut unanswered = Vec::new();
            for file in open {
                let answer = ask(self, texts, file)?;
                let missed = self.missing();
                if missed.is_empty() {
                    write(answer)?;
                } else {
                    missing.extend(missed);
                    unanswered.push(file);
                }
            }
            self.add(db, texts, &missing)?;
            open = unanswered;
        }
        Ok(())
    }
}
