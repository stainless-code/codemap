//! Exports that a list of unused code leaves out, because the code hands on the
//! whole module.

use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{Connection, OptionalExtension};
use codemap_impact::Problem;
use codemap_project::Config;
use codemap_text::js;
use indexmap::IndexMap;
use rustc_hash::FxHashSet;

use crate::Question;
use crate::tables::add_tables;

const MOST_MODULES: usize = 3;
const FEW_NAMES: usize = 10;

struct Unclear {
    name: String,
    defined_in: String,
    /// `src/a.ts:3`, where the module is handed on.
    place: String,
}

const UNCLEAR: &str = "
    WITH params(path_prefix, file_path, only_functions, without_tests) AS (SELECT ?1, ?2, ?3, ?4),
    whole AS MATERIALIZED (
      SELECT u.module, u.file_path, u.line_start
      FROM module_object_uses u CROSS JOIN params p
      WHERE u.name = '*' AND NOT (p.without_tests AND u.file_path IN (SELECT path FROM test_files))
    ),
    offered(module, path, name) AS (
      SELECT e.file_path, e.file_path, COALESCE(e.re_export_imported_name, e.name)
      FROM exports e
      WHERE e.file_path IN (SELECT module FROM whole)
        AND e.is_re_export = 0 AND e.is_default = 0 AND e.is_type_only = 0
      UNION
      SELECT from_file, to_file, to_name
      FROM re_export_chains
      WHERE from_file IN (SELECT module FROM whole) AND from_name != 'default'
    )
    SELECT s.id AS symbol_id, s.name, s.file_path AS defined_in, w.module, w.file_path, w.line_start
    FROM offered o
    CROSS JOIN params p
    CROSS JOIN symbols s ON s.name = o.name AND s.file_path = o.path AND s.scope_local_id = 0
    CROSS JOIN whole w ON w.module = o.module
    WHERE s.is_exported = 1 AND s.kind NOT IN ('interface', 'type')
      AND (p.only_functions = 0 OR (
        s.kind = 'function' AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.callee_symbol_id = s.id)
      ))
      AND substr(s.file_path, 1, length(p.path_prefix)) = p.path_prefix
      AND p.file_path IN ('', s.file_path)
      AND NOT EXISTS (
        SELECT 1 FROM (
          SELECT e.file_path, e.name FROM exports e
          WHERE e.file_path = s.file_path AND e.is_re_export = 0
            AND COALESCE(e.re_export_imported_name, e.name) = s.name
          UNION ALL
          SELECT r.from_file, r.from_name FROM re_export_chains r
          WHERE r.to_file = s.file_path
            AND r.to_name IN (s.name, IIF(s.is_default_export = 1, 'default', s.name))
        ) o
        WHERE EXISTS (
          SELECT 1 FROM import_specifiers i
          CROSS JOIN imports ON imports.id = i.import_id AND imports.resolved_path = o.file_path
          WHERE i.imported_name = o.name
        ) OR EXISTS (
          SELECT 1 FROM module_object_uses u WHERE u.module = o.file_path AND u.name = o.name
        )
      )
    ORDER BY w.file_path, w.line_start, w.module, s.file_path, s.line_start";

pub(super) fn exports(
    question: &Question,
    db: &Connection,
    config: &Config,
) -> Result<Option<String>, Problem> {
    let unit = match question.recipe_id() {
        "unimported-exports" => "export",
        "exported-functions-without-callers" => "function",
        _ => return Ok(None),
    };
    let (prefix, file) = (question.text("path_prefix"), question.text("file_path"));
    let is_indexed =
        || db.query_row("SELECT 1 FROM files WHERE path = ?", [file], |_| Ok(())).optional();
    if !file.is_empty() && is_indexed()?.is_none() {
        return Ok(Some(format!(
            "{file} isn't in the index, so this empty list says nothing about it. Check the path. For a folder use `path_prefix`."
        )));
    }
    let without_tests = question.value("count_test_imports") == Some(&Value::Integer(0));
    // A project can have a recipe of this name that doesn't read the table.
    add_tables(db, config, UNCLEAR).map_err(Problem::Refused)?;
    let mut statement = db.prepare(UNCLEAR)?;
    let mut rows = statement.query((prefix, file, unit == "function", without_tests))?;
    let mut seen = FxHashSet::default();
    let mut modules: IndexMap<String, Vec<Unclear>> = IndexMap::new();
    while let Some(row) = rows.next()? {
        let symbol: i64 = row.get("symbol_id")?;
        // Each counts once, where it is handed on first.
        if !seen.insert(symbol) {
            continue;
        }
        let (place, line): (String, i64) = (row.get("file_path")?, row.get("line_start")?);
        modules.entry(row.get("module")?).or_default().push(Unclear {
            name: row.get("name")?,
            defined_in: row.get("defined_in")?,
            place: format!("{place}:{line}"),
        });
    }
    let total = seen.len();
    if total == 0 {
        return Ok(None);
    }
    modules.sort_by(|_, a, _, b| b.len().cmp(&a.len()));
    let is_file =
        !file.is_empty() || modules.values().flatten().all(|unclear| unclear.defined_in == prefix);
    let are_named = is_file || total <= FEW_NAMES;
    let shown = if are_named { modules.len() } else { modules.len().min(MOST_MODULES) };
    let places: Vec<String> = modules
        .iter()
        .take(shown)
        .map(|(module, exports)| {
            let names: Vec<_> = exports.iter().map(|export| &*export.name).collect();
            let names = if are_named { format!(": {}", names.join(", ")) } else { String::new() };
            format!("{module} ({}{names}) in {}", js::with_commas(exports.len()), exports[0].place)
        })
        .collect();
    let others = match modules.len() - shown {
        0 => String::new(),
        others => format!(
            " and {} in {} more {}",
            js::with_commas(modules.values().skip(shown).map(Vec::len).sum()),
            js::with_commas(others),
            if others == 1 { "module" } else { "modules" }
        ),
    };
    let are_left_out = if total == 1 { format!("{unit} is") } else { format!("{unit}s are") };
    Ok(Some(format!(
        "{} {are_left_out} left out that may be unused. The code hands on the whole module as an object, so Codemap can't tell what is used of it: {}{others}.",
        js::with_commas(total),
        places.join(", ")
    )))
}
