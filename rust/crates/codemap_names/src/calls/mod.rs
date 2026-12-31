//! Which function a call runs, and how sure that is.

mod ancestors;
mod class_members;
mod go;
mod java;
mod keys;

pub use keys::KNOWN_KEY;
mod libraries;
mod python;
mod receivers;
mod value_types;

pub(crate) use self::class_members::{is_private_name, is_static};
pub(crate) use self::libraries::have_test_globals_changed;
use rusqlite::{Connection, Row, Statement};
use rustc_hash::FxHashSet;

use self::go::GoCall;
use self::java::JavaCall;
use self::libraries::{Libraries, TestGlobals};
use self::python::PythonCall;
use self::receivers::{MemberCall, Receivers, Target};
use crate::index::{Binding, Form, Import, Index, Kind, Modules, Need, Site, Space, Symbol};
use crate::sql::{Chosen, Columns, FOLLOWED_ELSEWHERE};
use crate::texts::{File, Name, Texts};

/// What the index says about a call.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Answer {
    symbol: Option<i64>,
    /// `callee_resolution_kind`. Empty: nobody knows what is called.
    kind: Option<&'static str>,
    receiver: Option<i64>,
}

/// `["store",".repo"]` for the call of `store.repo.get`.
fn way_of_names(callee: &str) -> Option<String> {
    let (object, _) = callee.rsplit_once('.').filter(|_| !callee.contains(['(', '*', '[']))?;
    let mut names = object.split('.');
    let first = std::iter::once(names.next()?.to_owned());
    Some(
        first
            .chain(names.map(|name| format!(".{name}")))
            .collect::<serde_json::Value>()
            .to_string(),
    )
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
           this_class_scope_id, this_is_static, scope_local_id, receiver_type,
           callee_symbol_id, callee_resolution_kind, receiver_symbol_id,
           coalesce(provenance = 'fixture', 0), caller_symbol_id, line_start,
           args_count, is_constructor_call
    FROM calls WHERE provenance IS NOT 'creates'";

/// A name that creates an object member calls that member.
const CREATED_MEMBERS: &str = "
    UPDATE main.calls AS call SET
      callee_resolution_kind = 'same-file',
      callee_symbol_id = (
        SELECT s.id FROM file_numbers f JOIN symbols s ON s.file_path = f.path
        WHERE f.id = call.file AND s.name = call.callee_name
          AND s.name_line = call.line_start
          AND s.name_column_start = call.column_start
          AND s.kind IN ('method', 'getter', 'setter', 'property')
      )
    WHERE provenance = 'creates'";

const UPDATE: &str = "
    UPDATE main.calls SET callee_symbol_id = ?, callee_resolution_kind = ?, receiver_symbol_id = ?
    WHERE id = ?";

/// Members of Go and Java that nobody calls where they stand. They follow the same files as calls.
const VALUES: &str = r#"
    SELECT r.id, r.file_path, r.name, r.receiver_type, b.resolved_symbol_id, r.scope_local_id
    FROM "references" r LEFT JOIN bindings b ON b.reference_id = r.id
    WHERE r.receiver_type IS NOT NULL"#;

/// An answer that differs from the one in the index.
type Change = (i64, Answer);
/// The method that a reference means now, and whether it is of the same file.
type ValueChange = (i64, Option<(i64, bool)>);

pub(crate) fn resolve(
    db: &Connection,
    index: &Index,
    texts: &mut Texts,
    is_library: &mut dyn FnMut(&str, &str) -> bool,
) -> rusqlite::Result<()> {
    db.execute(CREATED_MEMBERS, [])?;
    db.execute("DELETE FROM call_sources", [])?;
    let mut resolver = Resolver::new(db, index, texts, is_library)?;
    let mut changes = Vec::new();
    let mut calls =
        db.prepare(&format!("{CALLS} AND file_path NOT IN {FOLLOWED_ELSEWHERE} ORDER BY id"))?;
    let mut rows = calls.query([])?;
    while let Some(row) = rows.next()? {
        changes.extend(resolver.change(row)?);
    }
    drop(rows);
    write_changes(db, changes)?;
    let mut values = db.prepare(&format!("{VALUES} ORDER BY r.id"))?;
    let mut rows = values.query([])?;
    let mut changes = Vec::new();
    while let Some(row) = rows.next()? {
        changes.extend(resolver.value(row)?);
    }
    drop(rows);
    write_values(db, changes)?;
    write_sources(db, index, resolver.receivers, |_| true)
}

/// Follows the calls in these files again, and writes only what differs.
pub(crate) fn update(
    db: &Connection,
    index: &mut Index,
    texts: &mut Texts,
    files: &[String],
    is_library: &mut dyn FnMut(&str, &str) -> bool,
) -> rusqlite::Result<()> {
    let chosen = Chosen::only(files.iter().map(String::as_str));
    let is_chosen = chosen.condition("file_path");
    let is_in_chosen =
        format!("file IN (SELECT id FROM file_numbers WHERE {})", chosen.condition("path"));
    db.execute(&format!("{CREATED_MEMBERS} AND {is_in_chosen}"), chosen.params())?;
    db.execute(
        &format!(
            "DELETE FROM call_sources WHERE {is_chosen} AND file_path NOT IN {FOLLOWED_ELSEWHERE}"
        ),
        chosen.params(),
    )?;
    let mut calls = db.prepare(&format!("{CALLS} AND file_path = ? ORDER BY id"))?;
    let others: FxHashSet<String> = db
        .prepare(&format!("SELECT path FROM files WHERE path IN {FOLLOWED_ELSEWHERE}"))?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut open: Vec<File> =
        files.iter().filter(|path| !others.contains(*path)).map(|path| texts.file(path)).collect();
    while !open.is_empty() {
        let (unanswered, missing) = ask(db, index, texts, open, &mut calls, is_library)?;
        index.add(db, texts, &missing)?;
        open = unanswered;
    }
    Ok(())
}

/// Gives the files whose calls lead to others that aren't loaded, and those.
fn ask(
    db: &Connection,
    index: &Index,
    texts: &mut Texts,
    files: Vec<File>,
    calls: &mut Statement,
    is_library: &mut dyn FnMut(&str, &str) -> bool,
) -> rusqlite::Result<(Vec<File>, FxHashSet<File>)> {
    let mut missing = FxHashSet::default();
    let mut answered = FxHashSet::default();
    let mut unanswered = Vec::new();
    let mut resolver = Resolver::new(db, index, texts, is_library)?;
    let mut values = db.prepare_cached(&format!("{VALUES} AND r.file_path = ? ORDER BY r.id"))?;
    for file in files {
        let mut changes = Vec::new();
        let mut value_changes = Vec::new();
        let mut rows = calls.query([resolver.receivers.members.texts.path(file)])?;
        while let Some(row) = rows.next()? {
            changes.extend(resolver.change(row)?);
        }
        if index.go.has(file) || index.java.has(file) {
            let mut rows = values.query([resolver.receivers.members.texts.path(file)])?;
            while let Some(row) = rows.next()? {
                value_changes.extend(resolver.value(row)?);
            }
        }
        let missed = index.missing();
        if missed.is_empty() {
            write_changes(db, changes)?;
            write_values(db, value_changes)?;
            answered.insert(file);
        } else {
            missing.extend(missed);
            unanswered.push(file);
        }
    }
    write_sources(db, index, resolver.receivers, |file| answered.contains(&file))?;
    Ok((unanswered, missing))
}

fn write_changes(db: &Connection, changes: Vec<Change>) -> rusqlite::Result<()> {
    let mut update = db.prepare_cached(UPDATE)?;
    for (id, answer) in changes {
        update.execute((answer.symbol, answer.kind, answer.receiver, id))?;
    }
    Ok(())
}

fn write_values(db: &Connection, changes: Vec<ValueChange>) -> rusqlite::Result<()> {
    let mut delete = db.prepare_cached("DELETE FROM bindings WHERE reference_id = ?")?;
    let mut write = db.prepare_cached(
        "INSERT OR REPLACE INTO bindings (reference_id, resolved_symbol_id, resolution_kind)
         VALUES (?, ?, ?)",
    )?;
    for (id, method) in changes {
        match method {
            Some((method, is_own)) => {
                write.execute((id, method, if is_own { "same-file" } else { "imported" }))?
            }
            None => delete.execute([id])?,
        };
    }
    Ok(())
}

struct Resolver<'a> {
    index: &'a Index,
    receivers: Receivers<'a>,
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
            libraries: Libraries::new(db, index, is_library)?,
            test_globals: TestGlobals::load(db, texts)?,
            receivers: Receivers::new(db, index, texts)?,
        })
    }

    fn change(&mut self, row: &Row) -> rusqlite::Result<Option<Change>> {
        let answer = self.resolve(row)?;
        let is_same = answer.kind == row.optional_text(10)?
            && answer.symbol == row.get(9)?
            && answer.receiver == row.get(11)?;
        Ok(if is_same { None } else { Some((row.get(0)?, answer)) })
    }

    fn value(&mut self, row: &Row) -> rusqlite::Result<Option<ValueChange>> {
        let file = row.file(1, self.receivers.members.texts)?;
        let (way, name) = (row.text(3)?, row.text(2)?);
        let found = if self.index.java.has(file) {
            self.java_method_as_value(file, row.get(5)?, way, name)?
        } else {
            self.go_method_as_value(file, way, name)
        };
        let stored: Option<i64> = row.get(4)?;
        let is_same = found.map(|(_, id)| id) == stored;
        Ok(if is_same {
            None
        } else {
            Some((row.get(0)?, found.map(|(declared, id)| (id, declared == file))))
        })
    }

    fn resolve(&mut self, row: &Row) -> rusqlite::Result<Answer> {
        let texts = &mut *self.receivers.members.texts;
        let file = row.file(1, texts)?;
        let callee = row.text(2)?;
        let scope = row.get(7)?;
        if self.index.python.has(file) {
            let own_class = row.get(5)?;
            if row.get(12)? {
                let name = texts.name(callee);
                return Ok(self.fixture(file, name, own_class, row.get(13)?));
            }
            let (id, columns) = (row.get(0)?, row.get(3)?);
            let typed = |way| MemberCall {
                id,
                file,
                scope,
                callee,
                columns,
                this_class: None,
                this_is_static: false,
                receiver_type: Some(way),
            };
            if let Some(way) = row.optional_text(8)? {
                return self.typed_method(&typed(way));
            }
            let answer = self.python(&PythonCall { file, scope, callee, own_class })?;
            // `store.save()` for a variable `store = Store()` of a module
            return match way_of_names(callee).filter(|_| scope.is_some() && answer == UNKNOWN) {
                Some(way) => self.typed_method(&typed(&way)),
                None => Ok(answer),
            };
        }
        if self.index.go.has(file) {
            let way = row.optional_text(8)?;
            let line = row.get(14)?;
            return Ok(self.go(&GoCall { file, line, scope, callee, way }));
        }
        let is_method_call: bool = row.get(4)?;
        if self.index.java.has(file) {
            return self.java(&JavaCall {
                file,
                scope: row.get::<_, Option<u32>>(7)?.unwrap_or_default(),
                callee,
                args: row.get::<_, Option<u32>>(15)?.unwrap_or_default(),
                is_method: is_method_call,
                is_constructor: row.get(16)?,
                way: row.optional_text(8)?,
            });
        }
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
        let is_import = matches!(binding, Binding::Imported(_) | Binding::Outside);
        let import = self.index.imports.named(call.file, receiver).filter(|_| is_import);
        if let Some(import) = import.filter(|import| import.imported == Name::STAR) {
            if !self.index.imports.is_namespace(call.file, receiver) {
                return Ok(UNKNOWN);
            }
            let target = self.index.imports.target_of(call.file, import);
            let symbol = target.and_then(|target| self.export_of(target, member));
            return Ok(symbol.map_or(UNRESOLVED, Answer::imported));
        }
        if let Some(module) = import.and_then(|import| self.exported_module(call.file, import)) {
            self.receivers.members.reads.start(call.file);
            self.receivers.members.reads.add(module);
            if let Some(symbol) = self.export_of(module, member) {
                self.receivers.members.reads.add(symbol.file);
                return Ok(Answer::imported(symbol));
            }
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

    /// `api` in `import { api } from "./barrel"`, where the other file has
    /// `export * as api from "./api"`.
    fn exported_module(&self, file: File, import: Import) -> Option<File> {
        let target = self.index.imports.target_of(file, import)?;
        let (module, name) = self.index.exports.origin(target, import.imported, Modules::Known)?;
        (name == Name::STAR).then_some(module)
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
        let required = self.index.imports.required(file, name);
        let Some(declaration) = binding.symbol() else {
            // `import name = require("…")` has no symbol, so nothing else may
            // answer for the name, and two of them can't be told apart.
            let target = required.first()?.target;
            let is_only = required.iter().all(|other| other.target == target);
            return target.filter(|_| matches!(binding, Binding::Outside) && is_only);
        };
        if declaration.file != file {
            return None;
        }
        required.iter().find(|module| module.is_held_by(declaration))?.target
    }
}

/// `call_sources` holds the files that a file's calls depend on without
/// importing them. An update reads it to know which calls to look at again.
fn write_sources(
    db: &Connection,
    index: &Index,
    receivers: Receivers,
    is_answered: impl Fn(File) -> bool,
) -> rusqlite::Result<()> {
    let mut insert: Statement =
        db.prepare("INSERT INTO call_sources (source_path, file_path) VALUES (?, ?)")?;
    let texts = &*receivers.members.texts;
    for (file, sources) in receivers.members.reads.into_sorted() {
        if !is_answered(file) {
            continue;
        }
        for source in sources {
            if source != file && !index.imports.has_target(file, source) {
                insert.execute((texts.path(source), texts.path(file)))?;
            }
        }
    }
    Ok(())
}
