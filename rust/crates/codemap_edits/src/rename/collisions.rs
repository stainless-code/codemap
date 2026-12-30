//! Whether the new name already means something else where the old one is used.

use rustc_hash::{FxHashMap, FxHashSet};

use super::check::{Target, is_member};
use super::exports::{ExportPlace, Exports};
use super::{Rename, Site};
use crate::ask::Ask;
use crate::sources::Sources;

pub(crate) struct Collisions<'a, 's> {
    pub(crate) rename: &'a Rename,
    pub(crate) ask: &'a Ask<'a>,
    pub(crate) sources: &'a Sources<'s>,
    /// The definitions that get the new name.
    pub(crate) targets: &'a [Target],
}

/// A name in a file, declared or used.
struct Named {
    line: u32,
    column: u32,
    scope: u32,
    kind: String,
    /// It means something in a scope that the index doesn't have, such as a
    /// block.
    is_hidden: bool,
    symbol: Option<i64>,
}

/// A type and a value may share a name.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Spaces {
    value: bool,
    r#type: bool,
}

impl Spaces {
    fn of(kind: &str) -> Self {
        let is_both = matches!(kind, "class" | "enum" | "namespace");
        let is_type = matches!(kind, "interface" | "type" | "type-param");
        Self { value: !is_type, r#type: is_both || is_type }
    }

    const fn meet(self, other: Self) -> bool {
        (self.value && other.value) || (self.r#type && other.r#type)
    }
}

impl Collisions<'_, '_> {
    /// The place, as `file:line`.
    pub(crate) fn find(&self, exports: &Exports, sites: &[&Site]) -> Option<String> {
        self.in_exports(exports)
            .or_else(|| self.in_global_names(exports))
            .or_else(|| self.in_scopes(sites))
    }

    fn clashes(&self, kind: &str) -> bool {
        self.targets.iter().any(|target| Spaces::of(kind).meet(Spaces::of(&target.kind)))
    }

    fn declarations(&self, file: &str, name: &str) -> Vec<Named> {
        let mut found = self.ask.list(
            "SELECT name_line, name_column_start, scope_local_id, kind
             FROM symbols WHERE file_path = ? AND name = ?",
            [file, name],
            |row| {
                Ok(Named {
                    line: row.get(0)?,
                    column: row.get(1)?,
                    scope: row.get(2)?,
                    kind: row.get(3)?,
                    is_hidden: false,
                    symbol: None,
                })
            },
        );
        found.retain(|named| !is_member(&named.kind));
        found
    }

    fn uses(&self, file: &str, name: &str) -> Vec<Named> {
        self.ask.list(
            r#"SELECT r.line_start, r.column_start, r.scope_local_id, r.kind,
                      r.unindexed_scope_local_id IS NOT NULL, b.resolved_symbol_id
               FROM "references" r LEFT JOIN bindings b ON b.reference_id = r.id
               WHERE r.file_path = ? AND r.name = ? AND r.kind != 'member'"#,
            [file, name],
            |row| {
                Ok(Named {
                    line: row.get(0)?,
                    column: row.get(1)?,
                    scope: row.get(2)?,
                    kind: row.get(3)?,
                    is_hidden: row.get(4)?,
                    symbol: row.get(5)?,
                })
            },
        )
    }

    /// A file that exports the symbol may export the new name already.
    fn in_exports(&self, exports: &Exports) -> Option<String> {
        let Rename { old_name, new_name, .. } = self.rename;
        let barrels = self.ask.texts(
            "SELECT from_file FROM re_export_chains WHERE from_name = ? AND to_name = from_name",
            [old_name],
        );
        let files = exports.definitions.iter().chain(&barrels);
        files.filter(|file| exports.publishes(file)).find_map(|file| {
            let taken = exports.place(file, new_name)?;
            let is_free = self.is_in_other_space(exports, &taken);
            (!is_free).then(|| format!("{}:{}", taken.file, taken.line))
        })
    }

    /// `export const A` beside `export interface A`
    fn is_in_other_space(&self, exports: &Exports, taken: &ExportPlace) -> bool {
        let Rename { old_name, new_name, .. } = self.rename;
        let is_at =
            |place: &ExportPlace, at: &Named| at.line == place.line && at.column == place.column;
        exports.definitions.contains(&taken.file)
            && exports.place(&taken.file, old_name).is_some_and(|own| {
                self.declarations(&taken.file, old_name).iter().any(|at| is_at(&own, at))
            })
            && self
                .declarations(&taken.file, new_name)
                .iter()
                .any(|at| is_at(taken, at) && !self.clashes(&at.kind))
    }

    /// Files without imports and exports share their names.
    fn in_global_names(&self, exports: &Exports) -> Option<String> {
        let is_script = |file: &str| {
            let ending = file.rsplit_once('.').map_or("", |(_, ending)| ending);
            matches!(ending, "ts" | "tsx" | "cts" | "ctsx" | "mts" | "mtsx")
                && !self.ask.is_module(file)
                && !self.sources.has_own_names(file)
        };
        if !exports.definitions.iter().any(|file| is_script(file)) {
            return None;
        }
        let taken: Vec<(String, u32, String)> = self.ask.list(
            "SELECT file_path, name_line, kind FROM symbols
             WHERE name = ? AND scope_local_id = 0
               AND kind NOT IN ('method', 'property', 'getter', 'setter')",
            [&self.rename.new_name],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        );
        let mut taken = taken.iter();
        let (file, line, _) =
            taken.find(|(file, _, kind)| self.clashes(kind) && is_script(file))?;
        Some(format!("{file}:{line}"))
    }

    fn in_scopes(&self, sites: &[&Site]) -> Option<String> {
        let mut seen = FxHashSet::default();
        sites.iter().filter(|site| seen.insert(site.file)).find_map(|site| {
            let has_import = sites
                .iter()
                .any(|other| other.file == site.file && other.kind.ends_with("import_specifier"));
            self.in_file(site.file, has_import).map(|line| format!("{}:{line}", site.file))
        })
    }

    /// The line in `file` where the new name is in the way.
    fn in_file(&self, file: &str, has_import: bool) -> Option<u32> {
        let Rename { old_name, new_name, .. } = self.rename;
        let mut homes: Vec<u32> = Vec::new();
        for target in self.targets.iter().filter(|target| target.file == file) {
            if !homes.contains(&target.scope) {
                homes.push(target.scope);
            }
        }
        let imported: Vec<bool> = if has_import {
            self.ask.list(
                "SELECT is_type_only FROM import_specifiers WHERE file_path = ? AND kind = 'named'
                 AND imported_name = ? AND local_name = imported_name",
                [file, old_name],
                |row| row.get(0),
            )
        } else {
            Vec::new()
        };
        if !imported.is_empty() && !homes.contains(&0) {
            homes.push(0);
        }
        if homes.is_empty() {
            return None;
        }
        // Nobody knows whether an import brings a type or a value.
        let takes_all = imported.first() == Some(&false);
        let in_the_way = |named: &Named| takes_all || self.clashes(&named.kind);

        if homes.contains(&0) {
            let taken: Vec<u32> = self.ask.list(
                "SELECT line FROM import_specifiers WHERE file_path = ? AND local_name = ?",
                [file, new_name],
                |row| row.get(0),
            );
            if let Some(line) = taken.first() {
                return Some(*line);
            }
        }
        let mut taken = self.declarations(file, new_name);
        taken.retain(in_the_way);
        let mut new_uses = self.uses(file, new_name);
        new_uses.retain(in_the_way);
        if taken.is_empty() && new_uses.is_empty() {
            return None;
        }
        let renamed: FxHashSet<i64> = self.targets.iter().map(|target| target.id).collect();
        let mut old_uses = self.uses(file, old_name);
        old_uses.retain(|named| {
            in_the_way(named)
                && named.symbol.map_or(!named.is_hidden, |symbol| renamed.contains(&symbol))
        });
        let names = FileNames { scopes: self.scopes(file), taken, new_uses, old_uses };
        homes.into_iter().find_map(|home| names.clash_with(home))
    }

    fn scopes(&self, file: &str) -> FxHashMap<u32, Option<u32>> {
        let scopes = self.ask.list(
            "SELECT local_id, parent_local_id FROM scopes WHERE file_path = ?",
            [file],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        scopes.into_iter().collect()
    }
}

struct FileNames {
    /// Each scope with the one around it.
    scopes: FxHashMap<u32, Option<u32>>,
    /// What declares the new name.
    taken: Vec<Named>,
    new_uses: Vec<Named>,
    old_uses: Vec<Named>,
}

impl FileNames {
    /// `home` is the scope with the definition that gets the new name.
    fn clash_with(&self, home: u32) -> Option<u32> {
        // The last one counts if a scope has several.
        let taken_in = |scope: u32| {
            self.taken.iter().rev().find(|named| named.scope == scope).map(|named| named.line)
        };
        if let Some(line) = taken_in(home) {
            return Some(line);
        }
        // A use of the new name would now mean the symbol.
        let caught = self.new_uses.iter().filter(|named| !named.is_hidden).find(|named| {
            self.path(named.scope, home)
                .is_some_and(|path| !path.iter().any(|scope| taken_in(*scope).is_some()))
        });
        if let Some(caught) = caught {
            return Some(caught.line);
        }
        // A use of the symbol would now mean something nearer.
        self.old_uses.iter().find_map(|named| {
            let path = self.path(named.scope, home)?;
            let mut hidden = self.new_uses.iter().filter(|other| other.is_hidden);
            let hidden = hidden.find(|other| other.scope == named.scope).map(|other| other.line);
            hidden.or_else(|| path.iter().find_map(|scope| taken_in(*scope)))
        })
    }

    /// The scopes from `scope` out to `home`, without `home`.
    fn path(&self, scope: u32, home: u32) -> Option<Vec<u32>> {
        let mut path = Vec::new();
        let mut current = Some(scope);
        while let Some(scope) = current {
            if scope == home {
                return Some(path);
            }
            path.push(scope);
            current = self.scopes.get(&scope).copied().flatten();
        }
        None
    }
}
