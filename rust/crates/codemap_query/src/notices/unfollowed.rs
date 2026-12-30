//! What an answer can't say about files whose imports and names nobody follows.

use codemap_answers::sql;
use codemap_db::rusqlite::{self, Connection};
use codemap_db::unfollowed::{Unfollowed, language_of};

use super::{Missing, has_rows};
use crate::Question;

/// They have no rows about such a file, or only empty ones.
const TABLES: [&str; 12] = [
    "bindings",
    "call_sources",
    "dependencies",
    "exports",
    "import_only_uses",
    "module_cycles",
    "module_object_uses",
    "package_imports",
    "re_export_chains",
    "references",
    "type_heritage",
    "unlinked_files",
];
const COLUMNS: [&str; 9] = [
    "base_file_path",
    "base_symbol_id",
    "callee_resolution_kind",
    "callee_symbol_id",
    "is_barrel",
    "is_exported",
    "resolved_path",
    "resolved_symbol_id",
    "re_export_resolved_path",
];

/// Parameters with a file that the question is about.
const FILES: [&str; 5] = ["target", "file_path", "define_in", "entry", "module"];
const PREFIXES: [&str; 3] = ["path_prefix", "in_file", "in"];

const CODE: &str = "SELECT 1 FROM files WHERE language IN
    ('ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro', 'mdx')";

pub(super) fn find(question: &Question, db: &Connection) -> rusqlite::Result<Option<Missing>> {
    let needs_names = TABLES.iter().any(|table| sql::reads(question.sql, table))
        || sql::tokens(question.sql).iter().any(|token| {
            let name = token.rsplit('.').next().unwrap_or(token);
            COLUMNS.iter().any(|column| name.eq_ignore_ascii_case(column))
        });
    if !needs_names {
        return Ok(None);
    }
    for file in FILES.map(|param| question.text(param)) {
        if let Some(language) = language_of(db, file)? {
            return Ok(Some(Missing {
                message: format!(
                    "Codemap can't answer this for {file}: it reads what is in a {language} file, but doesn't follow its imports and names yet. `codemap search` finds the places where a name is written."
                ),
                is_blind: true,
            }));
        }
    }
    let prefix =
        PREFIXES.map(|param| question.text(param)).into_iter().find(|text| !text.is_empty());
    let Some(files) = Unfollowed::below(db, prefix.unwrap_or_default())? else { return Ok(None) };
    let its = if files.files() == 1 { "its" } else { "their" };
    Ok(Some(Missing {
        message: format!(
            "This answer leaves out what depends on imports and names in {files}. Codemap reads what is in them, but doesn't follow {its} imports and names yet."
        ),
        is_blind: !has_rows(db, CODE)?,
    }))
}
