//! Patterns of the config and paths of a question that fit no file. What they
//! were to look at is then never looked at, and the answer seems clean.

use codemap_answers::sql;
use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_index::IndexCoverage;
use codemap_text::near_pattern;

use super::Missing;
use crate::Question;

const RULES_NAMED: usize = 3;

/// A mistake that only a change of the config repairs.
pub(super) struct Wrong {
    pub(super) missing: Missing,
    /// Where it stands: `boundaries`, `rules` or `params`.
    pub(super) setting: &'static str,
}

struct Files(Vec<String>);

impl Files {
    fn read(db: &Connection) -> rusqlite::Result<Self> {
        super::texts(db, "SELECT path FROM files").map(Self)
    }

    fn near(&self, pattern: &str) -> String {
        near_pattern(pattern, &self.0.iter().map(String::as_str).collect::<Vec<_>>())
    }
}

pub(super) fn entry_files(db: &Connection) -> rusqlite::Result<Option<String>> {
    let sql = "SELECT glob FROM entry_file_globs AS entry
               WHERE NOT EXISTS (SELECT 1 FROM files WHERE path GLOB entry.glob) ORDER BY glob";
    let globs = super::texts(db, sql)?;
    let (patterns, matches, them) = match globs.len() {
        0 => return Ok(None),
        1 => ("pattern", "matches", "it"),
        _ => ("patterns", "match", "them"),
    };
    let files = Files::read(db)?;
    let hints = globs.iter().map(|glob| match files.near(glob) {
        hint if globs.len() > 1 && !hint.is_empty() => format!(" \"{glob}\":{hint}"),
        hint => hint,
    });
    let hints: String = hints.collect();
    let globs: Vec<String> = globs.iter().map(|glob| format!("\"{glob}\"")).collect();
    Ok(Some(format!(
        "The \"entryFiles\" {patterns} {} {matches} no indexed file.{hints} Fix or remove {them} in the Codemap config.",
        globs.join(", ")
    )))
}

/// One pattern of a rule. `fits` is whether there is a file for it.
struct Pattern {
    kind: String,
    rule: String,
    option: String,
    glob: String,
    fits: bool,
}

const PATTERNS: &str = "
    WITH patterns(kind, rule, option, glob) AS (
      SELECT 'boundary', name, 'from_glob', from_glob FROM boundary_rules WHERE action = 'deny'
      UNION ALL
      SELECT 'boundary', name, 'to_glob', to_glob FROM boundary_rules WHERE action = 'deny'
      UNION ALL
      SELECT 'banned-import', name, 'from', from_glob FROM banned_import_rules
      UNION ALL
      SELECT 'banned-call', name, 'from', from_glob FROM banned_call_rules
    )
    SELECT kind, rule, option, glob, EXISTS (SELECT 1 FROM files WHERE path GLOB glob)
    FROM patterns";

/// The rules that a question reads and that can never find anything.
fn rules(question: &Question, db: &Connection) -> rusqlite::Result<Option<Wrong>> {
    let sources = sql::sources(question.sql);
    let reads = |table: &str| sources.iter().any(|source| &*source.table == table);
    let asked = if question.recipe_id() == "rule-violations" { question.text("kind") } else { "" };
    let is_asked = |kind: &str| {
        let table = match kind {
            "boundary" => "boundary_rules",
            "banned-import" => "banned_import_rules",
            _ => "banned_call_rules",
        };
        (asked.is_empty() || asked == kind) && reads(table)
    };
    if !["boundary", "banned-import", "banned-call"].iter().any(|kind| is_asked(kind)) {
        return Ok(None);
    }
    let mut patterns = db
        .prepare(PATTERNS)?
        .query_map([], |row| {
            Ok(Pattern {
                kind: row.get(0)?,
                rule: row.get(1)?,
                option: row.get(2)?,
                glob: row.get(3)?,
                fits: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    patterns.retain(|pattern| is_asked(&pattern.kind));
    let of_rule = |a: &Pattern, b: &Pattern| (&a.kind, &a.rule) == (&b.kind, &b.rule);
    patterns.sort_by(|a, b| (&a.kind, &a.rule).cmp(&(&b.kind, &b.rule)));
    let all: Vec<&[Pattern]> = patterns.chunk_by(of_rule).collect();
    let blind: Vec<&&[Pattern]> =
        all.iter().filter(|rule| rule.iter().any(|pattern| !pattern.fits)).collect();
    if blind.is_empty() {
        return Ok(None);
    }
    let files = Files::read(db)?;
    let mut sentences: Vec<String> = blind
        .iter()
        .take(RULES_NAMED)
        .map(|rule| {
            let patterns: Vec<String> = rule
                .iter()
                .filter(|pattern| !pattern.fits)
                .map(|Pattern { option, glob, .. }| {
                    let hint = files.near(glob);
                    format!("its \"{option}\" pattern \"{glob}\" matches no indexed file.{hint}")
                })
                .collect();
            let Pattern { kind, rule, .. } = &rule[0];
            format!("The {kind} rule \"{rule}\" can't find anything: {}", patterns.join(" And "))
        })
        .collect();
    let more = blind.len().saturating_sub(RULES_NAMED);
    if more > 0 {
        sentences.push(format!("The same is true for {more} more."));
    }
    let them = if blind.len() == 1 { "it" } else { "them" };
    sentences.push(format!("Fix or remove {them} in the Codemap config."));
    let setting = if blind[0][0].kind == "boundary" { "boundaries" } else { "rules" };
    let is_blind = blind.len() == all.len();
    Ok(Some(Wrong { missing: Missing { message: sentences.join(" "), is_blind }, setting }))
}

/// A file, the start of a path, or either a file or a folder.
const PARAMS: [&str; 5] = ["path_prefix", "in_file", "file_path", "target", "entry"];
const BELOW: &str = "SELECT 1 FROM files WHERE substr(path, 1, length(?1)) = ?1 LIMIT 1";
const FILE: &str = "SELECT 1 FROM files WHERE path = ?";
const PACKAGE: &str = "SELECT 1 FROM package_entries
    WHERE package_name = ?1 OR substr(?1, 1, length(package_name) + 1) = package_name || '/'";

/// A path in the parameters that leads to no file, if that is why there is no
/// row.
fn params(
    question: &Question,
    db: &Connection,
    is_empty: impl FnOnce() -> Result<bool, String>,
) -> Result<Option<Wrong>, rusqlite::Error> {
    let has = |sql: &str, value: &str| {
        db.prepare_cached(sql)?.query_row([value], |_| Ok(())).optional().map(|row| row.is_some())
    };
    for name in PARAMS {
        let value = question.text(name);
        let is_path = value.contains(['/', '.']) && !value.contains(['*', '?', '[']);
        let is_prefix = name == "path_prefix" && !value.is_empty();
        if !(is_path || is_prefix) {
            continue;
        }
        let folder = format!("{}/", value.trim_end_matches('/'));
        let (is_there, is_folder) = match name {
            "path_prefix" => (has(BELOW, value)?, false),
            "in_file" => (has(FILE, value)? || has(BELOW, &folder)?, false),
            "entry" => (has(FILE, value)? || has(PACKAGE, value)?, has(BELOW, &folder)?),
            _ => (has(FILE, value)?, has(BELOW, &folder)?),
        };
        if is_there || IndexCoverage::read(db)?.is_partial() || !is_empty().unwrap_or(false) {
            return Ok(None);
        }
        let advice = if name == "file_path" && question.value("path_prefix").is_some() {
            " For a folder use `path_prefix`.".to_owned()
        } else if is_folder {
            format!(" `{name}` takes a file, and this is a folder.")
        } else {
            String::new()
        };
        let hint = if is_folder { String::new() } else { Files::read(db)?.near(value) };
        let message = format!(
            "{value} isn't in the index, so this empty list says nothing about it. Check the path.{advice}{hint}"
        );
        return Ok(Some(Wrong { missing: Missing { message, is_blind: true }, setting: "params" }));
    }
    Ok(None)
}

pub(super) fn find(
    question: &Question,
    db: &Connection,
    is_empty: impl FnOnce() -> Result<bool, String>,
) -> rusqlite::Result<Vec<Wrong>> {
    // Then something else is wrong, and another message says it.
    if !super::has_rows(db, "SELECT 1 FROM files")? {
        return Ok(Vec::new());
    }
    Ok(rules(question, db)?.into_iter().chain(params(question, db, is_empty)?).collect())
}

/// The same for the whole config, for somebody who has just written it.
pub fn wrong_patterns(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let all_rules = Question {
        sql: "SELECT 1 FROM boundary_rules, banned_import_rules, banned_call_rules",
        ..Question::default()
    };
    if !super::has_rows(db, "SELECT 1 FROM files")? {
        return Ok(Vec::new());
    }
    let rules = rules(&all_rules, db)?.map(|wrong| wrong.missing.message);
    Ok(rules.into_iter().chain(entry_files(db)?).collect())
}
