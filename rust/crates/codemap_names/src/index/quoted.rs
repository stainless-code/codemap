//! `declare module "x" { … }`: in a file without an import or export it says
//! what the module has, and in any other one it adds to it.

use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::Loaded;
use super::scopes::is_quoted_module;
use super::symbols::Symbol;
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Name, Texts};

pub(crate) struct QuotedModules {
    /// Those with a name that means one module everywhere.
    declarations: FxHashMap<String, Vec<Declaration>>,
    /// The files that declare a module, for a file that imports it.
    declared_for: FxHashMap<(File, Name), Vec<File>>,
    /// The module of a block that adds to one, by the block's scope.
    extended: FxHashMap<File, Vec<(u32, File)>>,
    /// What such a block has in common with its module.
    shared: FxHashSet<(File, u32, Name)>,
    loaded: Rc<Loaded>,
}

struct Declaration {
    path: String,
    /// The folder of the package that the file belongs to.
    package: String,
}

const NAMESPACES: &str = "
    SELECT DISTINCT name, file_path, signature FROM symbols
    WHERE kind = 'namespace' AND scope_local_id = 0 ORDER BY file_path";

const PACKAGES: &str =
    "SELECT path FROM files WHERE path = 'package.json' OR path GLOB '*/package.json'";

const IMPORTS: &str = "SELECT DISTINCT file_path, source FROM imports";

/// The parser writes the names that a block takes from its module like
/// `import("x").Name`.
const TAKEN: &str = "
    SELECT d.file_path, d.scope_local_id, d.type_taken, d.resolved_path
    FROM dynamic_imports d
    JOIN scopes s ON s.file_path = d.file_path AND s.local_id = d.scope_local_id
      AND s.kind = 'namespace' AND s.owner_symbol_name = d.source_text
    WHERE d.source_kind = 'type'";

impl QuotedModules {
    pub(super) fn new(db: &Connection, loaded: &Rc<Loaded>) -> rusqlite::Result<Self> {
        Ok(Self {
            declarations: declarations(db)?,
            declared_for: FxHashMap::default(),
            extended: FxHashMap::default(),
            shared: FxHashSet::default(),
            loaded: Rc::clone(loaded),
        })
    }

    pub(super) fn read(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &Chosen,
    ) -> rusqlite::Result<()> {
        let is_chosen = files.condition("d.file_path");
        let mut statement = db.prepare_cached(&format!("{TAKEN} AND {is_chosen}"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let (file, scope) = (row.file(0, texts)?, row.get(1)?);
            if let Some(module) = row.optional_file(3, texts)? {
                self.extended.entry(file).or_default().push((scope, module));
            }
            if let Some(name) = row.optional_text(2)? {
                self.shared.insert((file, scope, texts.name(name)));
            }
        }
        if self.declarations.is_empty() {
            return Ok(());
        }
        let is_chosen = files.condition("file_path");
        let mut statement = db.prepare_cached(&format!("{IMPORTS} WHERE {is_chosen}"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            if let Some(declarations) = self.declarations.get(row.text(1)?) {
                let nearest = nearest_to(row.text(0)?, declarations);
                let files = nearest.map(|one| texts.file(&one.path)).collect();
                self.declared_for.insert((row.file(0, texts)?, row.name(1, texts)?), files);
            }
        }
        Ok(())
    }

    pub(crate) fn declared_for(&self, file: File, module: Name) -> &[File] {
        self.loaded.look(file);
        self.declared_for.get(&(file, module)).map_or(&[], Vec::as_slice)
    }

    /// The module that the block with this scope adds to.
    pub(crate) fn extended(&self, file: File, scope: u32) -> Option<File> {
        self.loaded.look(file);
        let blocks = self.extended.get(&file)?;
        blocks.iter().find(|&&(block, _)| block == scope).map(|&(_, module)| module)
    }

    /// Whether the module has the declaration too, and this one only adds to it.
    pub(crate) fn is_shared(&self, symbol: &Symbol) -> bool {
        self.loaded.look(symbol.file);
        self.shared.contains(&(symbol.file, symbol.scope, symbol.name))
    }
}

/// Without a relative name, which means another module in each folder, and
/// without one with a star, which means many.
fn declarations(db: &Connection) -> rusqlite::Result<FxHashMap<String, Vec<Declaration>>> {
    let mut found: FxHashMap<String, Vec<Declaration>> = FxHashMap::default();
    let mut packages: Option<FxHashSet<String>> = None;
    let mut statement = db.prepare_cached(NAMESPACES)?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let (name, signature) = (row.text(0)?, row.text(2)?);
        let is_declared = signature.starts_with("declare ") && is_quoted_module(signature);
        if !is_declared || name.starts_with('.') || name.contains('*') {
            continue;
        }
        let packages = match &packages {
            Some(packages) => packages,
            None => packages.insert(
                db.prepare_cached(PACKAGES)?
                    .query_map([], |row| Ok(folder_of(row.text(0)?).to_owned()))?
                    .collect::<rusqlite::Result<_>>()?,
            ),
        };
        let path = row.text(1)?.to_owned();
        let package = folders_around(&path).find(|&folder| packages.contains(folder));
        let package = package.unwrap_or_default().to_owned();
        found.entry(name.to_owned()).or_default().push(Declaration { path, package });
    }
    Ok(found)
}

/// TypeScript reads the declarations that a tsconfig includes. Mostly they
/// belong to a package around the file, and a nearer one goes first.
fn nearest_to<'a>(path: &str, all: &'a [Declaration]) -> impl Iterator<Item = &'a Declaration> {
    let nearest = folders_around(path).find(|&folder| all.iter().any(|one| one.package == folder));
    let nearest = nearest.map(str::to_owned);
    all.iter().filter(move |one| Some(&one.package) == nearest.as_ref())
}

fn folder_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

/// From the inside out, the last one is the project's.
fn folders_around(path: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(folder_of(path)), |&folder| {
        (!folder.is_empty()).then(|| folder_of(folder))
    })
}
