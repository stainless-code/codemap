use std::ops::Range;

use rusqlite::Connection;
use rustc_hash::FxHashMap;

use super::scopes::{is_global_augmentation, is_quoted_module};
use crate::sql::Columns;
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
            "class" => Self::Class,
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

pub(crate) struct Symbols {
    /// By file, then name, then id, with the quoted modules of a name last.
    all: Vec<Symbol>,
    named: FxHashMap<(File, Name), Range<u32>>,
}

const SYMBOLS: &str = "
    SELECT id, file_path, name, line_start, scope_local_id, kind, is_exported = 1,
           body_line_count IS NOT NULL,
           CASE WHEN kind = 'namespace' OR (
             kind = 'function' AND body_line_count IS NULL AND scope_local_id = 0
           ) THEN signature END
    FROM symbols ORDER BY id";

impl Symbols {
    pub(super) fn load(db: &Connection, texts: &mut Texts) -> rusqlite::Result<Self> {
        let mut statement = db.prepare(SYMBOLS)?;
        let mut rows = statement.query([])?;
        let mut all = Vec::new();
        while let Some(row) = rows.next()? {
            let kind = Kind::from(row.text(5)?);
            all.push(Symbol {
                id: row.get(0)?,
                file: row.file(1, texts)?,
                name: row.name(2, texts)?,
                line: row.get(3)?,
                scope: row.get(4)?,
                kind,
                is_exported: row.get(6)?,
                has_body: row.get(7)?,
                form: form_of(kind, row.optional_text(8)?),
            });
        }
        all.sort_unstable_by_key(|symbol| {
            (symbol.file, symbol.name, symbol.form == Form::QuotedModule, symbol.id)
        });
        let mut named = FxHashMap::default();
        let mut start = 0;
        for group in all.chunk_by(|a, b| (a.file, a.name) == (b.file, b.name)) {
            let end = start + codemap_text::count(group.len());
            named.insert((group[0].file, group[0].name), start..end);
            start = end;
        }
        Ok(Self { all, named })
    }

    /// The declarations of a name in a file, also the quoted modules.
    pub(crate) fn declared(&self, file: File, name: Name) -> &[Symbol] {
        self.named
            .get(&(file, name))
            .map_or(&[], |range| &self.all[range.start as usize..range.end as usize])
    }

    /// The declarations that a name can lead to, in the order of the file.
    pub(crate) fn named(&self, file: File, name: Name) -> &[Symbol] {
        let declared = self.declared(file, name);
        let quoted = declared.partition_point(|symbol| symbol.form != Form::QuotedModule);
        &declared[..quoted]
    }
}

fn form_of(kind: Kind, signature: Option<&str>) -> Form {
    let Some(signature) = signature else { return Form::Plain };
    match kind {
        Kind::Namespace if is_quoted_module(signature) => Form::QuotedModule,
        Kind::Namespace if is_global_augmentation(signature) => Form::Global,
        Kind::Function if !is_global_augmentation(signature) => Form::Signature,
        _ => Form::Plain,
    }
}
