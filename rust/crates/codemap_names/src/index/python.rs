//! What a name means in Python.
//!
//! The parser has left out the variables of functions, so every name here leads
//! to the module, to a class or function around it, or out of the file. What a
//! module offers stands in `exports`, also the names that it only imports.

use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::{Binding, Index, Kind, Loaded, Symbol};
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Name, Texts};

pub(crate) struct Python {
    files: FxHashSet<File>,
    /// Scopes that show their names only to themselves.
    classes: FxHashSet<(File, u32)>,
    /// By the scope that an import binds its name in.
    imports: FxHashMap<(File, u32, Name), Vec<Import>>,
    /// The targets of `from a import *`.
    stars: FxHashMap<File, Vec<Option<File>>>,
    /// The declarations beside a module, `a.pyi` for `a.py`. Nothing before
    /// somebody has looked.
    stubs: Option<FxHashMap<File, File>>,
    builtins: FxHashSet<Name>,
    loaded: Rc<Loaded>,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Import {
    pub(crate) source: Name,
    /// [`Name::STAR`] for a whole module.
    name: Name,
    target: Option<File>,
}

/// What a name leads to.
#[derive(Clone, Copy)]
pub(crate) enum Thing<'a> {
    Symbol(&'a Symbol),
    Module(File),
    /// Imported, but not from a file of the project. With the import.
    Outside(File, Name),
    /// A file of the project should have it, and doesn't.
    Missing,
}

const SPECIFIERS: &str = "
    SELECT s.file_path, s.local_name, s.source, s.imported_name, i.resolved_path,
           -- Only a lazy import stands in a function.
           IIF(i.kind <> 'lazy', 0, coalesce((
             SELECT o.local_id FROM scopes o
             WHERE o.file_path = s.file_path AND o.kind IN ('function', 'method')
               AND i.line_number BETWEEN o.line_start AND o.line_end
             ORDER BY o.line_start DESC, o.local_id DESC LIMIT 1
           ), 0))
    FROM files f
    CROSS JOIN import_specifiers s ON s.file_path = f.path
    CROSS JOIN imports i ON i.id = s.import_id
    WHERE f.language = 'python'";

impl Python {
    pub(super) fn new(texts: &mut Texts, loaded: &Rc<Loaded>) -> Self {
        Self {
            files: FxHashSet::default(),
            classes: FxHashSet::default(),
            imports: FxHashMap::default(),
            stars: FxHashMap::default(),
            stubs: None,
            builtins: BUILTINS.iter().map(|name| texts.name(name)).collect(),
            loaded: Rc::clone(loaded),
        }
    }

    pub(super) fn read(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &Chosen,
    ) -> rusqlite::Result<()> {
        let is_chosen = files.condition("path");
        let sql = format!("SELECT path FROM files WHERE language = 'python' AND {is_chosen}");
        let mut statement = db.prepare_cached(&sql)?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            self.files.insert(row.file(0, texts)?);
        }
        if self.files.is_empty() {
            return Ok(());
        }
        if self.stubs.is_none() {
            let mut stubs = FxHashMap::default();
            let mut statement = db.prepare(
                "SELECT path FROM files WHERE language = 'python' AND path GLOB '*.pyi'",
            )?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                let path = row.text(0)?;
                stubs.insert(texts.file(&path[..path.len() - 1]), texts.file(path));
            }
            self.stubs = Some(stubs);
        }
        let is_chosen = files.condition("f.path");
        let mut statement = db.prepare_cached(&format!(
            "SELECT f.path, o.local_id FROM files f CROSS JOIN scopes o ON o.file_path = f.path
             WHERE f.language = 'python' AND o.kind = 'class' AND {is_chosen}"
        ))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            self.classes.insert((row.file(0, texts)?, row.get(1)?));
        }
        let mut statement =
            db.prepare_cached(&format!("{SPECIFIERS} AND {is_chosen} ORDER BY s.id"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let local = row.name(1, texts)?;
            let target = row.optional_file(4, texts)?;
            if local == Name::STAR {
                self.stars.entry(file).or_default().push(target);
                continue;
            }
            let import = Import { source: row.name(2, texts)?, name: row.name(3, texts)?, target };
            self.imports.entry((file, row.get(5)?, local)).or_default().push(import);
        }
        Ok(())
    }

    pub(super) fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    pub(crate) fn has(&self, file: File) -> bool {
        self.loaded.look(file);
        self.files.contains(&file)
    }

    /// The files that this one takes all names from.
    pub(super) fn stars_of(&self, file: File) -> impl Iterator<Item = File> {
        self.stars.get(&file).into_iter().flatten().rev().copied().flatten()
    }

    /// The import of a name in a scope. Of several, which stand for each other in
    /// a `try` or an `if`, the first one that leads into the project.
    fn import(&self, file: File, scope: u32, name: Name) -> Option<Import> {
        let imports = self.imports.get(&(file, scope, name))?;
        imports.iter().find(|import| import.target.is_some()).or_else(|| imports.first()).copied()
    }
}

/// The modules between which a name is handed on.
struct Way<'a> {
    module: File,
    name: Name,
    before: Option<&'a Way<'a>>,
}

impl<'a> Index {
    /// `name` is one name, or a module as `import a.b` names it.
    pub(crate) fn resolve_python(&'a self, file: File, name: Name, scope: u32) -> Binding<'a> {
        match self.python_thing(file, name, scope) {
            Some(Thing::Symbol(symbol)) if symbol.file == file => Binding::SameFile(symbol),
            Some(Thing::Symbol(symbol)) => {
                let is_direct = self.imports.has_target(file, symbol.file);
                let binding = if is_direct { Binding::Imported } else { Binding::ReExported };
                binding(Some(symbol))
            }
            Some(Thing::Module(_) | Thing::Missing) => Binding::Imported(None),
            Some(Thing::Outside(..)) => Binding::Outside,
            None if self.python.builtins.contains(&name) => Binding::Global,
            None => Binding::Unresolved,
        }
    }

    /// Nothing if no scope around it has the name.
    pub(crate) fn python_thing(&'a self, file: File, name: Name, scope: u32) -> Option<Thing<'a>> {
        let scopes = self.scopes.of(file);
        let mut next = Some(scope);
        while let Some(here) = next.filter(|&here| here != 0) {
            if here == scope || !self.python.classes.contains(&(file, here)) {
                let declared = self.symbols.named_in(file, name, here);
                let declared = declared.iter().rfind(|symbol| symbol.scope == here);
                if let Some(symbol) = declared {
                    return Some(Thing::Symbol(symbol));
                }
                if let Some(import) = self.python.import(file, here, name) {
                    return Some(self.imported_thing(file, import, None));
                }
            }
            next = scopes.parent(here);
        }
        if let Some(found) = self.offered_at(file, name, None) {
            return Some(found);
        }
        // `import a.b` is known by its whole name only inside of the file.
        let import = self.python.import(file, 0, name)?;
        Some(self.imported_thing(file, import, None))
    }

    /// What `from module import name` brings.
    pub(crate) fn offered(&'a self, module: File, name: Name) -> Option<Thing<'a>> {
        self.offered_at(module, name, None)
    }

    fn imported_thing(&'a self, file: File, import: Import, way: Option<&Way>) -> Thing<'a> {
        match import.target {
            None => Thing::Outside(file, import.source),
            Some(target) if import.name == Name::STAR => Thing::Module(target),
            Some(target) => self.offered_at(target, import.name, way).unwrap_or(Thing::Missing),
        }
    }

    /// `way` is how the search came here.
    fn offered_at(&'a self, module: File, name: Name, way: Option<&Way>) -> Option<Thing<'a>> {
        let mut before = std::iter::successors(way, |way| way.before);
        if before.any(|way| (way.module, way.name) == (module, name)) {
            return None;
        }
        let way = Some(&Way { module, name, before: way });
        let imported =
            self.python.has(module).then(|| self.exports.re_export(module, name)).flatten();
        // One that leads out of the project may stand for a module that is only
        // there on some machines, with a declaration in its place.
        if let Some(import) = imported
            && let Some(target) = import.file
        {
            return Some(if import.is_module {
                Thing::Module(target)
            } else if target == module && import.name == name {
                Thing::Missing
            } else {
                self.offered_at(target, import.name, way).unwrap_or(Thing::Missing)
            });
        }
        if let Some(symbol) = self.declared_at_top(module, name) {
            return Some(Thing::Symbol(symbol));
        }
        if let Some(import) = self.python.import(module, 0, name).filter(|_| imported.is_some()) {
            return Some(Thing::Outside(module, import.source));
        }
        // The later one replaces the names of the ones before. Code that a tool has
        // written makes its names only when it runs, so they stand in the `.pyi`.
        // In `pkg/__init__.py`, `from .b import *` can bring a name that `b` has from `pkg`,
        // and then an earlier one has it.
        let mut is_missing = false;
        let starred = self.python.stars_of(module);
        let found = starred
            .chain(self.python.stubs.as_ref()?.get(&module).copied())
            .filter_map(|file| self.offered_at(file, name, way))
            .find(|thing| {
                let is_there = !matches!(thing, Thing::Missing);
                is_missing |= !is_there;
                is_there
            });
        found.or(is_missing.then_some(Thing::Missing))
    }

    /// The last one: `@overload` and `if` can come before it.
    fn declared_at_top(&'a self, module: File, name: Name) -> Option<&'a Symbol> {
        self.exports.local(module, name)?;
        let declared = self.symbols.named_in(module, name, 0).iter();
        let mut at_top = declared.filter(|symbol| symbol.scope == 0).rev();
        let is_code = |symbol: &&Symbol| matches!(symbol.kind, Kind::Function | Kind::Class);
        at_top.clone().find(is_code).or_else(|| at_top.next())
    }
}

#[rustfmt::skip]
const BUILTINS: &[&str] = &[
    "ArithmeticError", "AssertionError", "AttributeError", "BaseException", "BaseExceptionGroup",
    "BlockingIOError", "BrokenPipeError", "BufferError", "BytesWarning", "ChildProcessError",
    "ConnectionAbortedError", "ConnectionError", "ConnectionRefusedError", "ConnectionResetError",
    "DeprecationWarning", "EOFError", "Ellipsis", "EncodingWarning", "EnvironmentError",
    "Exception", "ExceptionGroup", "False", "FileExistsError", "FileNotFoundError",
    "FloatingPointError", "FutureWarning", "GeneratorExit", "IOError", "ImportError",
    "ImportWarning", "IndentationError", "IndexError", "InterruptedError", "IsADirectoryError",
    "KeyError", "KeyboardInterrupt", "LookupError", "MemoryError", "ModuleNotFoundError",
    "NameError", "None", "NotADirectoryError", "NotImplemented", "NotImplementedError", "OSError",
    "OverflowError", "PendingDeprecationWarning", "PermissionError", "ProcessLookupError",
    "PythonFinalizationError", "RecursionError", "ReferenceError", "ResourceWarning",
    "RuntimeError", "RuntimeWarning", "StopAsyncIteration", "StopIteration", "SyntaxError",
    "SyntaxWarning", "SystemError", "SystemExit", "TabError", "TimeoutError", "True", "TypeError",
    "UnboundLocalError", "UnicodeDecodeError", "UnicodeEncodeError", "UnicodeError",
    "UnicodeTranslateError", "UnicodeWarning", "UserWarning", "ValueError", "Warning",
    "WindowsError", "ZeroDivisionError", "__build_class__", "__debug__", "__doc__", "__file__",
    "__import__", "__loader__", "__name__", "__package__", "__path__", "__spec__", "abs", "aiter",
    "all", "anext", "any", "ascii", "bin", "bool", "breakpoint", "bytearray", "bytes", "callable",
    "chr", "classmethod", "compile", "complex", "copyright", "credits", "delattr", "dict", "dir",
    "divmod", "enumerate", "eval", "exec", "exit", "filter", "float", "format", "frozenset",
    "getattr", "globals", "hasattr", "hash", "help", "hex", "id", "input", "int", "isinstance",
    "issubclass", "iter", "len", "license", "list", "locals", "map", "max", "memoryview", "min",
    "next", "object", "oct", "open", "ord", "pow", "print", "property", "quit", "range",
    "reveal_type", "repr", "reversed", "round", "set", "setattr", "slice", "sorted",
    "staticmethod", "str", "sum", "super", "tuple", "type", "vars", "zip",
];
