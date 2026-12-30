//! Which function a call runs, and how sure that is.

mod class_members;
mod keys;

pub use keys::KNOWN_KEY;
mod libraries;
mod receivers;
mod value_types;

use rusqlite::{Connection, Row, Statement};
use rustc_hash::{FxHashMap, FxHashSet};

use self::libraries::{Libraries, TestGlobals};
use self::receivers::{MemberCall, Receivers, Target};
use crate::index::{Binding, Form, Index, Kind, Need, Site, Space, Symbol};
use crate::sql::Columns;
use crate::texts::{File, Name, Texts};

/// What the index says about a call.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Answer {
    symbol: Option<i64>,
    /// `callee_resolution_kind`. Empty: nobody knows what is called.
    kind: Option<&'static str>,
    receiver: Option<i64>,
}

const UNKNOWN: Answer = Answer { symbol: None, kind: None, receiver: None };
const UNRESOLVED: Answer = Answer { symbol: None, kind: Some("unresolved"), receiver: None };

impl Answer {
    fn imported(symbol: &Symbol) -> Self {
        Self { symbol: Some(symbol.id), kind: Some("imported"), receiver: None }
    }

    fn found(from: File, id: i64, file: File, receiver: Option<i64>) -> Self {
        let kind = if from == file { "same-file" } else { "imported" };
        Self { symbol: Some(id), kind: Some(kind), receiver }
    }

    fn target(from: File, target: Target) -> Self {
        Self::found(from, target.id, target.file, target.receiver)
    }
}

const CALLS: &str = "
    SELECT id, file_path, callee_name, column_end - column_start, is_method_call,
           this_class_scope_id, this_is_static, scope_local_id, receiver_type
    FROM calls WHERE provenance IS NULL OR provenance = 'ast' ORDER BY id";

/// A name that creates an object member calls that member.
const CREATED_MEMBERS: &str = "
    UPDATE calls SET
      callee_resolution_kind = 'same-file',
      callee_symbol_id = (
        SELECT s.id FROM symbols s
        WHERE s.name = calls.callee_name AND s.file_path = calls.file_path
          AND s.name_line = calls.line_start
          AND s.name_column_start = calls.column_start
          AND s.kind IN ('method', 'getter', 'setter', 'property')
      )
    WHERE provenance = 'creates'";

const UPDATE: &str = "
    UPDATE calls SET callee_symbol_id = ?, callee_resolution_kind = ?, receiver_symbol_id = ?
    WHERE id = ?";

pub(crate) fn resolve(
    db: &Connection,
    index: &Index,
    texts: &mut Texts,
    is_library: &mut dyn FnMut(&str, &str) -> bool,
) -> rusqlite::Result<()> {
    db.execute(CREATED_MEMBERS, [])?;
    let mut resolver = Resolver::new(db, index, texts, is_library)?;
    let mut answers = Vec::new();
    let mut calls = db.prepare(CALLS)?;
    let mut rows = calls.query([])?;
    while let Some(row) = rows.next()? {
        let answer = resolver.resolve(row)?;
        if answer != UNKNOWN {
            answers.push((row.get::<_, i64>(0)?, answer));
        }
    }
    drop(rows);

    let mut update = db.prepare(UPDATE)?;
    for (id, answer) in answers {
        update.execute((answer.symbol, answer.kind, answer.receiver, id))?;
    }
    write_sources(db, index, resolver.receivers)
}

/// `import name = require("…")` and `const name = require("…")`.
#[derive(Clone, Copy)]
struct RequiredModule {
    line: u32,
    target: File,
}

struct Resolver<'a> {
    index: &'a Index,
    receivers: Receivers<'a>,
    required: FxHashMap<(File, Name), Vec<RequiredModule>>,
    /// The names of `import * as name` that aren't only types.
    namespaces: FxHashSet<(File, Name)>,
    libraries: Libraries<'a>,
    test_globals: TestGlobals<'a>,
}

impl<'a> Resolver<'a> {
    fn new(
        db: &'a Connection,
        index: &'a Index,
        texts: &'a mut Texts,
        is_library: &'a mut dyn FnMut(&str, &str) -> bool,
    ) -> rusqlite::Result<Self> {
        Ok(Self {
            index,
            required: load_required(db, texts)?,
            namespaces: load_namespaces(db, texts)?,
            libraries: Libraries::new(db, index, is_library)?,
            test_globals: TestGlobals::load(db, texts)?,
            receivers: Receivers::new(db, index, texts)?,
        })
    }

    fn resolve(&mut self, row: &Row) -> rusqlite::Result<Answer> {
        let texts = &mut *self.receivers.members.texts;
        let file = row.file(1, texts)?;
        let callee = row.text(2)?;
        let scope = row.get(7)?;
        let is_method_call: bool = row.get(4)?;
        if !is_method_call {
            // The parser writes a name without its object only here.
            let name = texts.name(callee.rsplit('.').next().unwrap_or(callee));
            let written = texts.name(callee);
            return self.function(file, name, written, scope);
        }
        let call = MemberCall {
            id: row.get(0)?,
            file,
            scope,
            callee,
            columns: row.get(3)?,
            this_class: row.get(5)?,
            this_is_static: row.get(6)?,
            receiver_type: row.optional_text(8)?,
        };
        if callee.ends_with(']') {
            let (target, object) = self.receivers.method_with_key(&call)?;
            return Ok(target
                .map_or(Answer { symbol: None, kind: Some("key"), receiver: object }, |target| {
                    Answer::target(file, target)
                }));
        }
        self.method(&call)
    }

    fn method(&mut self, call: &MemberCall) -> rusqlite::Result<Answer> {
        let mut names = call.callee.split('.');
        let (Some(receiver), Some(member)) = (names.next(), names.next()) else {
            return Ok(UNKNOWN);
        };
        if receiver.is_empty() || member.is_empty() {
            return Ok(UNKNOWN);
        }
        if names.next().is_some() || matches!(receiver, "this" | "super") {
            return self.typed_method(call);
        }
        let texts = &mut *self.receivers.members.texts;
        let receiver = texts.name(receiver);
        let member = texts.name(member);
        let binding = self.index.resolve(Site::new(call.file, receiver, call.scope, Space::Value));
        let import = self.index.imports.named(call.file, receiver);
        if let Some(import) = import.filter(|import| import.imported == Name::STAR) {
            if !self.namespaces.contains(&(call.file, receiver)) {
                return Ok(UNKNOWN);
            }
            let is_import = matches!(binding, Binding::Imported(_) | Binding::Outside);
            let target = self.index.imports.target_of(call.file, import).filter(|_| is_import);
            let symbol = target.and_then(|target| self.export_of(target, member));
            return Ok(symbol.map_or(UNRESOLVED, Answer::imported));
        }

        let required = self.required_module(call.file, receiver, binding);
        if let Some(symbol) = required.and_then(|module| self.export_of(module, member)) {
            return Ok(Answer::imported(symbol));
        }
        let Some(symbol) = binding.symbol() else { return self.typed_method(call) };
        let in_namespace = |namespace: Option<&Symbol>| {
            let found = self.index.namespace_value(namespace?, member)?;
            Some(Answer { symbol: Some(found.id), kind: Some(binding.kind()), receiver: None })
        };
        if symbol.kind == Kind::Namespace {
            return Ok(in_namespace(Some(symbol)).unwrap_or(UNRESOLVED));
        }
        let namespace = self.index.namespace_beside(symbol);
        if symbol.form == Form::Signature && namespace.is_some() {
            return Ok(in_namespace(namespace).unwrap_or(UNRESOLVED));
        }
        let in_namespace = in_namespace(namespace).filter(|_| symbol.kind == Kind::Class);
        let own = self.typed_method(call)?;
        Ok(if own == UNKNOWN { in_namespace.unwrap_or(UNKNOWN) } else { own })
    }

    /// Follows the types of the object.
    fn typed_method(&mut self, call: &MemberCall) -> rusqlite::Result<Answer> {
        let target = self.receivers.method(call)?;
        Ok(target.map_or(UNKNOWN, |target| Answer::target(call.file, target)))
    }

    /// `written` is the name with everything in front of it.
    fn function(
        &mut self,
        file: File,
        name: Name,
        written: Name,
        scope: Option<u32>,
    ) -> rusqlite::Result<Answer> {
        let binding = self.index.resolve(Site::new(file, name, scope, Space::Value));
        let module = self
            .called_namespace(file, written, binding)
            .or_else(|| self.required_module(file, written, binding));
        if let Some(symbol) = module.and_then(|module| self.export_of(module, Name::DEFAULT)) {
            return Ok(Answer::imported(symbol));
        }
        let texts = &*self.receivers.members.texts;
        if matches!(binding, Binding::Unresolved) {
            let is_test = self.test_globals.has(file, name, texts)?;
            return Ok(if is_test {
                Answer { kind: Some("library"), ..UNKNOWN }
            } else {
                UNRESOLVED
            });
        }
        let symbol = binding.symbol();
        if let Some(variable) = symbol.filter(|symbol| symbol.file == file)
            && let Some(loaded) = self.receivers.loaded_export(variable)?
        {
            return Ok(Answer::found(file, loaded.id, loaded.file, None));
        }
        let texts = &*self.receivers.members.texts;
        let declaration = symbol.map(|symbol| (symbol.id, symbol.file));
        let is_library = self.libraries.has(file, name, declaration, texts)?;
        let kind = if is_library { "library" } else { binding.kind() };
        Ok(Answer { symbol: symbol.map(|symbol| symbol.id), kind: Some(kind), receiver: None })
    }

    fn export_of(&self, module: File, name: Name) -> Option<&'a Symbol> {
        self.index.exported(module, name, Need::Value)?.symbol()
    }

    /// `import * as run from "…"; run()` calls what the module exports as a whole.
    fn called_namespace(&self, file: File, name: Name, binding: Binding) -> Option<File> {
        if !matches!(binding, Binding::Imported(None) | Binding::Outside) {
            return None;
        }
        let import = self.index.imports.named(file, name)?;
        if import.imported == Name::STAR { import.linked_target() } else { None }
    }

    fn required_module(&self, file: File, name: Name, binding: Binding) -> Option<File> {
        let required = self.required.get(&(file, name))?;
        let Some(declaration) = binding.symbol() else {
            // `import name = require("…")` has no symbol, so nothing else may
            // answer for the name, and two of them can't be told apart.
            let target = required.first()?.target;
            let is_only = required.iter().all(|other| other.target == target);
            return (matches!(binding, Binding::Unresolved) && is_only).then_some(target);
        };
        if declaration.file != file {
            return None;
        }
        // A formatter may put `require("…")` on the line below the name.
        let lines = declaration.line..=declaration.line + 1;
        required.iter().find(|module| lines.contains(&module.line)).map(|module| module.target)
    }
}

const REQUIRED: &str = "
    SELECT i.file_path, substr(j.value, 6), i.line_number, i.resolved_path
    FROM imports i, json_each(i.specifiers) j
    WHERE i.kind = 'require' AND i.resolved_path IS NOT NULL
      AND j.value LIKE '* as %' AND i.is_type_only = 0
    ORDER BY i.id, j.key";

fn load_required(
    db: &Connection,
    texts: &mut Texts,
) -> rusqlite::Result<FxHashMap<(File, Name), Vec<RequiredModule>>> {
    let mut statement = db.prepare(REQUIRED)?;
    let mut rows = statement.query([])?;
    let mut required: FxHashMap<_, Vec<_>> = FxHashMap::default();
    while let Some(row) = rows.next()? {
        let key = (row.file(0, texts)?, row.name(1, texts)?);
        let module = RequiredModule { line: row.get(2)?, target: row.file(3, texts)? };
        required.entry(key).or_default().push(module);
    }
    Ok(required)
}

const NAMESPACES: &str = "
    SELECT file_path, local_name FROM import_specifiers
    WHERE kind = 'namespace' AND is_type_only = 0";

fn load_namespaces(
    db: &Connection,
    texts: &mut Texts,
) -> rusqlite::Result<FxHashSet<(File, Name)>> {
    let mut statement = db.prepare(NAMESPACES)?;
    let mut rows = statement.query([])?;
    let mut namespaces = FxHashSet::default();
    while let Some(row) = rows.next()? {
        namespaces.insert((row.file(0, texts)?, row.name(1, texts)?));
    }
    Ok(namespaces)
}

/// `call_sources` holds the files that a file's calls depend on without
/// importing them. An update reads it to know which calls to look at again.
fn write_sources(db: &Connection, index: &Index, receivers: Receivers) -> rusqlite::Result<()> {
    db.execute("DELETE FROM call_sources", [])?;
    let mut insert: Statement =
        db.prepare("INSERT INTO call_sources (source_path, file_path) VALUES (?, ?)")?;
    let texts = &*receivers.members.texts;
    for (file, sources) in receivers.members.reads.into_sorted() {
        for source in sources {
            if source != file && !index.imports.has_target(file, source) {
                insert.execute((texts.path(source), texts.path(file)))?;
            }
        }
    }
    Ok(())
}
