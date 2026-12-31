//! What the recipes `migrate-*` refuse, and what they leave alone.

use std::collections::BTreeSet;
use std::path::Path;

use codemap_db::unfollowed;
use codemap_js::Allocator;
use codemap_js::oxc::syntax::identifier::is_identifier_name;
use codemap_modules::Modules;
use rusqlite::types::Value;
use rusqlite::{Connection, params};
use rustc_hash::FxHashSet;

use crate::ask::Ask;
use crate::module_names::find_module_names;
use crate::rename::exports::Exports;
use crate::rename::modules::Lookup;
use crate::rename::skipped::{Search, Unseen, broken_files, in_order, sort};
use crate::rename::{RESERVED_WORDS, Site, cant_follow, is_member};
use crate::rows::{Row, text};
use crate::sources::Sources;
use crate::{Place, Problem};

pub(crate) struct Migration<'a> {
    pub(crate) db: &'a Connection,
    pub(crate) root: &'a Path,
    pub(crate) modules: &'a dyn Fn() -> &'a Modules,
    pub(crate) unseen: &'a dyn Fn() -> Result<Unseen, Problem>,
    /// Those of the parameters, in their order.
    pub(crate) values: &'a [Value],
}

impl Migration<'_> {
    /// Nothing for a recipe that isn't one of these.
    pub(crate) fn check(&self, recipe: &str, rows: &[Row]) -> Result<Vec<Place>, Problem> {
        let ask = Ask::new(self.db);
        let unseen =
            if recipe == "migrate-deprecated" { (self.unseen)()? } else { Unseen::default() };
        let found = match recipe {
            "migrate-deprecated" => self.deprecated(&ask, rows, unseen),
            "migrate-jsx-prop" => self.jsx_prop(&ask),
            "migrate-import-source" => Ok(self.other_names(&ask, rows)),
            _ => Ok(Vec::new()),
        };
        ask.finish()?;
        found.map_err(|reason| Problem::Refused(format!("codemap apply {recipe}: {reason}")))
    }

    fn text(&self, index: usize) -> Option<&str> {
        match self.values.get(index) {
            Some(Value::Text(text)) => Some(text),
            _ => None,
        }
    }

    /// Only below `in_file`, the third parameter of all of them.
    fn in_file(&self, places: impl IntoIterator<Item = (String, u32)>) -> Vec<Place> {
        in_order(places.into_iter().filter(|(file, _)| self.is_in_file(file)).collect())
    }

    fn is_in_file(&self, path: &str) -> bool {
        let wanted = self.text(2).unwrap_or_default().trim_end_matches('/');
        let rest = path.strip_prefix(wanted);
        wanted.is_empty() || rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    }

    /// Where the module is named and no row changes it.
    fn other_names(&self, ask: &Ask, rows: &[Row]) -> Vec<Place> {
        let edited: FxHashSet<(&str, u32)> =
            rows.iter().filter_map(Site::of).map(|site| (site.file, site.line)).collect();
        let mut places = find_module_names(ask, self.root, self.text(0).unwrap_or_default());
        places.retain(|(file, line)| !edited.contains(&(&**file, *line)));
        self.in_file(places)
    }

    /// An element with both attributes keeps them.
    fn jsx_prop(&self, ask: &Ask) -> Result<Vec<Place>, String> {
        let (old_name, new_name) = (self.text(0), self.text(1).unwrap_or_default());
        if !is_attribute(new_name) || old_name == Some(new_name) {
            return Err(format!("\"{new_name}\" is not a new attribute name."));
        }
        Ok(self.in_file(ask.list(
            "SELECT DISTINCT e.file_path, a.line
             FROM jsx_attributes a
             JOIN jsx_elements e ON e.id = a.element_id
             JOIN jsx_attributes o ON o.element_id = a.element_id
             WHERE a.name = ? AND o.name = ? AND e.component_name = COALESCE(?, e.component_name)",
            params![old_name, new_name, self.text(3)],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )))
    }

    fn deprecated(&self, ask: &Ask, rows: &[Row], unseen: Unseen) -> Result<Vec<Place>, String> {
        let symbol = self.text(0).unwrap_or_default();
        let replacement = self.text(1).unwrap_or_default();
        check_replacement(symbol, replacement)?;
        let has_to_be_deprecated = self.values.get(3) != Some(&Value::Integer(0));
        let targets = find_targets(ask, symbol, has_to_be_deprecated)?;

        let arena = Allocator::default();
        let sources = Sources::new(&arena, self.root);
        let lookup = Lookup::new(ask, (self.modules)());
        let definitions = targets.iter().map(|target| target.file.clone()).collect();
        let exports = Exports::new(symbol, definitions, &lookup);
        let sites: Vec<Site> = rows.iter().filter_map(Site::of).collect();
        // `Date.now` needs no import.
        // With `replacement_from`, each file has an import of its own.
        let is_name = !replacement.contains('.') && self.text(4).is_none_or(str::is_empty);
        if is_name {
            check_exports(ask, &sites, rows, replacement, &exports)?;
        }
        let mut places: BTreeSet<(String, u32)> = BTreeSet::new();
        places.extend(unchanged_uses(ask, symbol, &targets, &sites));
        if is_name {
            places.extend(barrels(ask, symbol, replacement, &exports));
        }
        let search =
            Search { ask, sources: &sources, lookup: &lookup, exports: &exports, old_name: symbol };
        let broken = broken_files(ask, &sources, symbol);
        let through_modules = search.uses_through_modules();
        let unseen = Unseen { scripts: files_that_only_import(ask, &targets), ..unseen };
        let skipped = search.find(&sites, &through_modules, &broken, &unseen);
        let (unreadable, skipped): (Vec<Place>, Vec<Place>) =
            skipped.into_iter().partition(|place| place.reason.is_some());
        let line = |place: &Place| u32::try_from(place.line_start).unwrap_or(u32::MAX);
        places.extend(skipped.iter().map(|place| (place.file_path.clone(), line(place))));
        let mut places = self.in_file(places);
        places.extend(unreadable.into_iter().filter(|place| self.is_in_file(&place.file_path)));
        sort(&mut places);
        Ok(places)
    }
}

/// `data-id`, `xlink:href`
fn is_attribute(name: &str) -> bool {
    let (space, name) =
        name.split_once(':').map_or((None, name), |(space, name)| (Some(space), name));
    let is_part = |part: &str| {
        // A `-` can stand anywhere but at the start.
        !part.starts_with('-') && is_identifier_name(&part.replace('-', "_"))
    };
    space.is_none_or(is_part) && is_part(name)
}

fn check_replacement(symbol: &str, replacement: &str) -> Result<(), String> {
    if !replacement.split('.').all(is_identifier_name) {
        return Err(format!("\"{replacement}\" is not a name like \"clock\" or \"Date.now\"."));
    }
    let first = replacement.split('.').next().unwrap_or_default();
    if RESERVED_WORDS.contains(&first) {
        return Err(format!("\"{first}\" is a reserved word."));
    }
    if replacement == symbol {
        return Err(format!("\"{symbol}\" is already the name."));
    }
    Ok(())
}

struct Declaration {
    id: i64,
    file: String,
    kind: String,
    line: u32,
    is_top: bool,
    is_exported: bool,
    is_deprecated: bool,
}

impl Declaration {
    fn place(&self) -> String {
        format!("{}:{}", self.file, self.line)
    }
}

/// The same rule as `targets` in `migrate-deprecated.sql`.
fn find_targets(
    ask: &Ask,
    symbol: &str,
    has_to_be_deprecated: bool,
) -> Result<Vec<Declaration>, String> {
    if let Some((file, language)) = ask.unfollowed_symbol(symbol) {
        return Err(cant_follow(symbol, &file, language));
    }
    let sql = format!(
        "SELECT id, file_path, kind, line_start, scope_local_id = 0, is_exported,
                COALESCE(doc_comment, '') LIKE '%@deprecated%'
         FROM symbols WHERE name = ? AND file_path NOT IN {} ORDER BY file_path, line_start",
        unfollowed::OTHER_LANGUAGES
    );
    let all: Vec<Declaration> = ask.list(&sql, [symbol], |row| {
        Ok(Declaration {
            id: row.get(0)?,
            file: row.get(1)?,
            kind: row.get(2)?,
            line: row.get(3)?,
            is_top: row.get(4)?,
            is_exported: row.get(5)?,
            is_deprecated: row.get(6)?,
        })
    });
    let is_top = |at: &Declaration| at.is_top && !is_member(&at.kind);
    // Another one in the file without the mark would get the new name too.
    let current: FxHashSet<String> =
        all.iter().filter(|at| is_top(at) && !at.is_deprecated).map(|at| at.file.clone()).collect();
    let is_target = |at: &Declaration| {
        let is_meant = if has_to_be_deprecated {
            !current.contains(&at.file)
        } else {
            at.is_exported || at.is_deprecated
        };
        is_top(at) && is_meant
    };
    if all.iter().any(is_target) {
        Ok(all.into_iter().filter(is_target).collect())
    } else {
        Err(why_none(symbol, &all, has_to_be_deprecated))
    }
}

fn why_none(symbol: &str, all: &[Declaration], has_to_be_deprecated: bool) -> String {
    let Some(first) = all.first() else { return format!("no symbol named \"{symbol}\".") };
    let top: Vec<_> = all.iter().filter(|at| at.is_top && !is_member(&at.kind)).collect();
    let mixed = top.iter().find(|at| {
        !at.is_deprecated && top.iter().any(|other| other.is_deprecated && other.file == at.file)
    });
    if let Some(mixed) = mixed {
        return format!(
            "{} has the same name and is not @deprecated. Add require_deprecated=false to migrate both.",
            mixed.place()
        );
    }
    if let Some(member) = all.iter().find(|at| is_member(&at.kind) && at.is_deprecated) {
        return format!(
            "{} is a {}. codemap can't find every use of a class member, so it does not migrate it.",
            member.place(),
            member.kind
        );
    }
    let place = top.first().map_or_else(|| first.place(), |first| first.place());
    if has_to_be_deprecated {
        format!("{place} is not @deprecated. Add require_deprecated=false to migrate it anyway.")
    } else {
        format!("{place} is not exported.")
    }
}

/// Uses that the index knows and no row changes.
fn unchanged_uses(
    ask: &Ask,
    symbol: &str,
    targets: &[Declaration],
    sites: &[Site],
) -> Vec<(String, u32)> {
    let edited: FxHashSet<(&str, u32, u32)> =
        sites.iter().map(|site| (site.file, site.line, site.column)).collect();
    // `import { now as time }` changes at `now`, and every `time` stays right.
    let aliases = ask.list(
        "SELECT file_path, local_name, imported_line, imported_column FROM import_specifiers
         WHERE imported_name = ? AND local_name != imported_name AND kind = 'named'",
        [symbol],
        |row| {
            let place: (Option<u32>, Option<u32>) = (row.get(2)?, row.get(3)?);
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, place))
        },
    );
    let aliases: FxHashSet<(String, String)> = aliases
        .into_iter()
        .filter(|(file, _, place)| {
            matches!(place, (Some(line), Some(column)) if edited.contains(&(file, *line, *column)))
        })
        .map(|(file, name, _)| (file, name))
        .collect();
    let uses = targets.iter().flat_map(|target| {
        ask.list(
            r#"SELECT r.file_path, r.name, r.line_start, r.column_start
               FROM bindings b
               JOIN "references" r ON r.id = b.reference_id
               JOIN symbols s ON s.id = b.resolved_symbol_id
               WHERE s.id = ?1
                 AND (r.name = s.name OR EXISTS (
                   SELECT 1 FROM import_specifiers i
                   WHERE i.file_path = r.file_path AND i.local_name = r.name
                     AND i.imported_name IN (?2, 'default')))
                 AND NOT (r.file_path = s.file_path AND (
                   r.line_start = s.name_line AND r.column_start = s.name_column_start
                   OR r.line_start > s.line_start AND r.line_start < s.line_end
                   OR EXISTS (
                     SELECT 1 FROM exports e
                     WHERE e.file_path = r.file_path AND e.local_line = r.line_start
                       AND e.local_column = r.column_start)))"#,
            params![target.id, symbol],
            |row| {
                Ok(((row.get::<_, String>(0)?, row.get::<_, String>(1)?), row.get(2)?, row.get(3)?))
            },
        )
    });
    uses.filter(|(name, line, column)| {
        !edited.contains(&(&name.0, *line, *column)) && !aliases.contains(name)
    })
    .map(|((file, _), line, _)| (file, line))
    .collect()
}

/// Files that pass the old name on, and not the new one.
fn barrels(ask: &Ask, symbol: &str, replacement: &str, exports: &Exports) -> Vec<(String, u32)> {
    let mut barrels: Vec<(String, u32, String)> = ask.list(
        "SELECT file_path, line_start, re_export_resolved_path FROM exports e
         WHERE is_re_export = 1 AND re_export_imported_name = ?
           AND re_export_resolved_path IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM exports x WHERE x.file_path = e.file_path AND x.name = ?)",
        [symbol, replacement],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    );
    barrels.retain(|(_, _, target)| exports.publishes(target));
    barrels.into_iter().map(|(file, line, _)| (file, line)).collect()
}

/// Vue, Svelte, Astro and MDX that import one of the targets.
fn files_that_only_import(ask: &Ask, targets: &[Declaration]) -> Vec<String> {
    let users = targets.iter().flat_map(|target| {
        ask.texts("SELECT file_path FROM import_only_uses WHERE symbol_id = ?", [target.id])
    });
    users.collect::<BTreeSet<_>>().into_iter().collect()
}

/// Every module that a changed import names has to export the new name.
fn check_exports(
    ask: &Ask,
    sites: &[Site],
    rows: &[Row],
    replacement: &str,
    exports: &Exports,
) -> Result<(), String> {
    for (site, row) in sites.iter().zip(rows) {
        let modules: Vec<Option<String>> = match site.kind {
            "import_specifier" => ask.list(
                "SELECT i.resolved_path
                 FROM import_specifiers s JOIN imports i ON i.id = s.import_id
                 WHERE s.file_path = ? AND s.kind = 'named'
                   AND (?, ?) IN (VALUES (s.line, s.column_start), (s.imported_line, s.imported_column))",
                params![site.file, site.line, site.column],
                |row| row.get(0),
            ),
            "namespace_member" => {
                let before = text(row, "before_pattern").unwrap_or_default();
                let object = before.split(['?', '.']).next().unwrap_or_default();
                ask.list(
                    "SELECT i.resolved_path
                     FROM import_specifiers s JOIN imports i ON i.id = s.import_id
                     WHERE s.file_path = ? AND s.kind = 'namespace' AND s.local_name = ?",
                    [site.file, object],
                    |row| row.get(0),
                )
            }
            _ => continue,
        };
        if let Some(Some(module)) = modules.first()
            && exports.place(module, replacement).is_none()
        {
            return Err(format!(
                "{module} does not export \"{replacement}\", which {}:{} would take from it. Export it there first, or change the imports by hand.",
                site.file, site.line
            ));
        }
    }
    Ok(())
}
