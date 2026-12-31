//! What an answer can't say about files whose imports and names nobody follows.

use codemap_answers::sql;
use codemap_db::rusqlite::{self, Connection};
use codemap_db::unfollowed::{FileCounts, language_of, other_language};

use super::{Missing, has_rows};
use crate::Question;

/// They have no rows about such a file, or only empty ones.
const TABLES: [&str; 11] = [
    "bindings",
    "call_sources",
    "dependencies",
    "exports",
    "import_only_uses",
    "module_cycles",
    "module_object_uses",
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

/// They edit scripts, or are about packages of npm. So does everything that reads
/// `package_imports`.
const SCRIPTS_ONLY: [&str; 4] =
    ["migrate-deprecated", "migrate-import-source", "package-usage", "rename-preview"];

/// They leave out files of a language, although codemap follows its names: nobody has
/// compared these lists with another judge, or its compiler says it already.
const LEFT_OUT: [(&str, &str, &str); 10] = [
    ("unimported-exports", "go", FUNCTIONS_OF_GO),
    ("unreached-files", "go", FUNCTIONS_OF_GO),
    ("exported-functions-without-callers", "rust", UNUSED_IN_RUST),
    ("unimported-exports", "rust", UNUSED_IN_RUST),
    ("unreached-files", "rust", UNUSED_IN_RUST),
    ("unused-imports", "rust", "`cargo check` lists every `use` that a file of Rust doesn't need."),
    ("exported-functions-without-callers", "java", UNUSED_IN_JAVA),
    ("unimported-exports", "java", UNUSED_IN_JAVA),
    ("unreached-files", "java", UNUSED_IN_JAVA),
    ("unused-imports", "java", "An editor for Java marks them."),
];
const FUNCTIONS_OF_GO: &str =
    "For functions of Go that nobody calls, ask `exported-functions-without-callers`.";
const UNUSED_IN_RUST: &str =
    "`cargo check` lists what its own crate doesn't use. For a `pub` name, ask `codemap impact`.";
const UNUSED_IN_JAVA: &str = "Annotations, reflection and service files can use anything in Java. For one name, ask `codemap impact`.";

/// Parameters with a file that the question is about.
const FILES: [&str; 5] = ["target", "file_path", "define_in", "entry", "module"];
const PREFIXES: [&str; 3] = ["path_prefix", "in_file", "in"];

const CODE: &str = "SELECT 1 FROM files WHERE language IN
    ('ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro', 'mdx')";

pub(super) fn find(question: &Question, db: &Connection) -> rusqlite::Result<Option<Missing>> {
    let tokens = sql::tokens(question.sql);
    let names = |wanted: &[&str]| {
        tokens.iter().any(|token| {
            let name = token.rsplit('.').next().unwrap_or(token);
            wanted.iter().any(|one| name.eq_ignore_ascii_case(one))
        })
    };
    let reads = |tables: &[&str]| tables.iter().any(|table| sql::reads(question.sql, table));
    if SCRIPTS_ONLY.contains(&question.bundled_id()) || reads(&["package_imports"]) {
        return about_scripts(question, db);
    }
    let mut left_out = Vec::new();
    for (recipe, language, instead) in LEFT_OUT {
        if recipe == question.bundled_id()
            && let Some(files) = FileCounts::of_language_below(db, language, prefix(question))?
        {
            left_out.push(format!("This list leaves out {files}. {instead}"));
        }
    }
    if !left_out.is_empty() {
        return Ok(Some(Missing { message: left_out.join(" "), is_blind: !has_rows(db, CODE)? }));
    }
    if !reads(&TABLES) && !names(&COLUMNS) {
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
    let Some(files) = FileCounts::unfollowed_below(db, prefix(question))? else { return Ok(None) };
    let its = if files.files() == 1 { "its" } else { "their" };
    Ok(Some(Missing {
        message: format!(
            "This answer leaves out what depends on imports and names in {files}. Codemap reads what is in them, but doesn't follow {its} imports and names yet."
        ),
        is_blind: !has_rows(db, CODE)?,
    }))
}

/// A recipe about packages of npm, or one that edits files.
fn about_scripts(question: &Question, db: &Connection) -> rusqlite::Result<Option<Missing>> {
    for file in FILES.map(|param| question.text(param)) {
        if let Some(language) = other_language(db, file)? {
            return Ok(Some(Missing {
                message: format!(
                    "Codemap can't answer this for {file}: this question is only for JavaScript and TypeScript, not for {language}."
                ),
                is_blind: true,
            }));
        }
    }
    let Some(files) = FileCounts::others_below(db, prefix(question))? else { return Ok(None) };
    Ok(Some(Missing {
        message: format!(
            "This answer is only about JavaScript and TypeScript, and leaves out {files}."
        ),
        is_blind: !has_rows(db, CODE)?,
    }))
}

fn prefix<'a>(question: &'a Question) -> &'a str {
    let given = PREFIXES.map(|param| question.text(param)).into_iter();
    given.into_iter().find(|text| !text.is_empty()).unwrap_or_default()
}
