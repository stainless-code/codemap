use std::ops::Range;
use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::FxHashMap;

use super::Loaded;
use super::scopes::{is_global_augmentation, is_quoted_module};
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Name, Texts};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Class,
    Interface,
    Type,
    TypeParam,
    Enum,
    Namespace,
    Function,
    Const,
    Let,
    Var,
    Param,
    /// A method, a property, a getter or a setter: no name leads to it directly.
    Member,
    Other,
}

impl From<&str> for Kind {
    fn from(kind: &str) -> Self {
        match kind {
            // In Go, `struct`.
            "class" | "struct" => Self::Class,
            "interface" => Self::Interface,
            "type" => Self::Type,
            "type-param" => Self::TypeParam,
            "enum" => Self::Enum,
            "namespace" => Self::Namespace,
            "function" => Self::Function,
            "const" => Self::Const,
            "let" => Self::Let,
            "var" => Self::Var,
            "param" => Self::Param,
            "method" | "property" | "getter" | "setter" => Self::Member,
            _ => Self::Other,
        }
    }
}

/// What sets a declaration apart from others with its name in the module.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Form {
    Plain,
    /// `declare global { … }`
    Global,
    /// A function without a body at the top of the module.
    Signature,
    /// `declare module "x" { … }`, which no name leads to.
    QuotedModule,
}

#[derive(Debug)]
pub(crate) struct Symbol {
    pub(crate) id: i64,
    pub(crate) file: File,
    pub(crate) name: Name,
    pub(crate) line: u32,
    pub(crate) scope: u32,
    pub(crate) kind: Kind,
    pub(crate) form: Form,
    pub(crate) is_exported: bool,
    pub(crate) has_body: bool,
}

impl Symbol {
    pub(crate) fn is_global(&self) -> bool {
        self.form == Form::Global
    }
}

/// Up to here, it is faster to look at all declarations of a name.
const FEW: usize = 32;

pub(crate) struct Symbols {
    /// By file, then name, then id. Behind the own declarations of a name come
    /// those for everybody, and then the quoted modules.
    all: Vec<Symbol>,
    named: FxHashMap<(File, Name), Range<u32>>,
    /// Only for names that a file declares often: from the first to the last
    /// declaration in a scope, among those with the name.
    in_scopes: FxHashMap<(File, Name, u32), Range<u32>>,
    defaults: FxHashMap<File, Vec<DefaultExport>>,
    loaded: Rc<Loaded>,
}

/// A symbol behind `export default`. An interface and a class can share it.
pub(crate) struct DefaultExport {
    pub(crate) id: i64,
    pub(crate) kind: Kind,
    pub(crate) name: Name,
    pub(crate) scope: u32,
}

const SYMBOLS: &str = "
    SELECT id, file_path, name, line_start, scope_local_id, kind, is_exported = 1,
           body_line_count IS NOT NULL,
           CASE WHEN kind = 'namespace' OR signature GLOB 'global *' OR (
             kind = 'function' AND body_line_count IS NULL AND scope_local_id = 0
           ) THEN signature END,
           is_default_export = 1
    FROM symbols";

impl Symbols {
    pub(super) fn new(loaded: &Rc<Loaded>) -> Self {
        Self {
            all: Vec::new(),
            named: FxHashMap::default(),
            in_scopes: FxHashMap::default(),
            defaults: FxHashMap::default(),
            loaded: Rc::clone(loaded),
        }
    }

    pub(super) fn read(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &Chosen,
    ) -> rusqlite::Result<()> {
        let is_chosen = files.condition("file_path");
        let mut statement =
            db.prepare_cached(&format!("{SYMBOLS} WHERE {is_chosen} ORDER BY id"))?;
        let mut rows = statement.query(files.params())?;
        let mut all = Vec::new();
        while let Some(row) = rows.next()? {
            let kind = Kind::from(row.text(5)?);
            let (id, file, scope) = (row.get(0)?, row.file(1, texts)?, row.get(4)?);
            let name = row.name(2, texts)?;
            if row.get(9)? {
                let symbol = DefaultExport { id, kind, name, scope };
                self.defaults.entry(file).or_default().push(symbol);
            }
            all.push(Symbol {
                id,
                file,
                name,
                line: row.get(3)?,
                scope,
                kind,
                is_exported: row.get(6)?,
                has_body: row.get(7)?,
                form: form_of(kind, row.optional_text(8)?),
            });
        }
        all.sort_unstable_by_key(|symbol| {
            let last = (symbol.form == Form::QuotedModule, symbol.is_global());
            (symbol.file, symbol.name, last, symbol.id)
        });
        let mut start = codemap_text::count(self.all.len());
        for group in all.chunk_by(|a, b| (a.file, a.name) == (b.file, b.name)) {
            let end = start + codemap_text::count(group.len());
            self.named.insert((group[0].file, group[0].name), start..end);
            start = end;
            if group.len() > FEW {
                for (at, symbol) in (0..).zip(group) {
                    let key = (symbol.file, symbol.name, symbol.scope);
                    self.in_scopes.entry(key).or_insert(at..at).end = at + 1;
                }
            }
        }
        self.all.append(&mut all);
        Ok(())
    }

    /// The declarations of a name in a file, also the quoted modules.
    pub(crate) fn declared(&self, file: File, name: Name) -> &[Symbol] {
        self.loaded.look(file);
        self.named
            .get(&(file, name))
            .map_or(&[], |range| &self.all[range.start as usize..range.end as usize])
    }

    pub(crate) fn defaults(&self, file: File) -> &[DefaultExport] {
        self.loaded.look(file);
        self.defaults.get(&file).map_or(&[], Vec::as_slice)
    }

    /// The declarations that a name can lead to, in the order of the file, with
    /// those of `declare global` last.
    pub(crate) fn named(&self, file: File, name: Name) -> &[Symbol] {
        let declared = self.declared(file, name);
        let quoted = declared.partition_point(|symbol| symbol.form != Form::QuotedModule);
        &declared[..quoted]
    }

    /// Of [`Self::named`], at least those in this scope.
    pub(crate) fn named_in(&self, file: File, name: Name, scope: u32) -> &[Symbol] {
        let named = self.named(file, name);
        if named.len() <= FEW {
            return named;
        }
        let Some(range) = self.in_scopes.get(&(file, name, scope)) else { return &[] };
        let end = named.len().min(range.end as usize);
        named.get(range.start as usize..end).unwrap_or_default()
    }
}

fn form_of(kind: Kind, signature: Option<&str>) -> Form {
    let Some(signature) = signature else { return Form::Plain };
    match kind {
        Kind::Namespace if is_quoted_module(signature) => Form::QuotedModule,
        _ if is_global_augmentation(signature) => Form::Global,
        Kind::Function => Form::Signature,
        _ => Form::Plain,
    }
}
