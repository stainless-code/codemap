//! Data that the question reads, and that the index doesn't have.

use std::sync::LazyLock;

use codemap_answers::sql;
use codemap_coverage::OUTDATED_FILES;
use codemap_db::meta;
use codemap_db::rusqlite::{self, Connection};
use codemap_project::config::is_default_include;
use codemap_project::{Config, no_match_message, repositories_left_out};
use codemap_text::js;
use regex::Regex;
use rustc_hash::FxHashSet;

use super::{Missing, first_files, has_rows, texts, unfollowed};
use crate::Question;

const EXPORT_RECIPES: [&str; 5] = [
    "find-export-sites",
    "public-api",
    "unimported-exports",
    "exported-functions-without-callers",
    "exports-by-coverage",
];

const NO_CLONES: &str = r#"Copied-code detection is off, so this answer says nothing about copies. Turn it on with "clones": { "enabled": true } in the Codemap config, then run `codemap`."#;
const NO_COVERAGE: &str = "No coverage data is loaded, so coverage is not measured in this answer (null or left out). Run the tests with coverage, then `codemap ingest-coverage <coverage-final.json|lcov.info>`.";
const NO_MANIFEST: &str = "No package.json is indexed that Codemap can read, so this answer says nothing about declared packages.";

const COMPLETE_CLONE: &str = "complete the clone with `git config --unset remote.origin.partialclonefilter` and `git fetch --refetch`, then run `codemap --full`";
const LOAD_HISTORY: &str =
    r#"load the history from a JSON file with "churn": { "file": "<path>" } in the Codemap config"#;

struct Rules {
    kind: &'static str,
    table: &'static str,
    find: &'static str,
    missing: &'static str,
    option: &'static str,
}

const RULES: [Rules; 3] = [
    Rules {
        kind: "boundary",
        table: "boundary_rules",
        find: "SELECT 1 FROM boundary_rules WHERE action = 'deny'",
        missing: "No boundaries are configured that forbid an import",
        option: r#""boundaries""#,
    },
    Rules {
        kind: "banned-import",
        table: "banned_import_rules",
        find: "SELECT 1 FROM banned_import_rules",
        missing: "No banned-import rules are configured",
        option: r#""rules""#,
    },
    Rules {
        kind: "banned-call",
        table: "banned_call_rules",
        find: "SELECT 1 FROM banned_call_rules",
        missing: "No banned-call rules are configured",
        option: r#""rules""#,
    },
];

/// Why a recipe has no numbers for an older commit.
pub fn why_no_base(sql: &str) -> Option<String> {
    let sources = sql::sources(sql);
    let source = sources.iter().find(|source| {
        !source.is_optional && matches!(&*source.table, "coverage" | "file_churn")
    })?;
    Some(format!("it reads {}, which Codemap has for the current code only", source.table))
}

pub(super) fn find(
    question: &Question,
    db: &Connection,
    config: &Config,
) -> rusqlite::Result<Vec<Missing>> {
    let sources = sql::sources(question.sql);
    let needed: FxHashSet<&str> =
        sources.iter().filter(|source| !source.is_optional).map(|source| &*source.table).collect();
    // A recipe says so too if it shows an empty column.
    let all: FxHashSet<&str> = if question.recipe.is_some() {
        sources.iter().map(|source| &*source.table).collect()
    } else {
        needed.clone()
    };
    let mut missing = Vec::new();
    let mut add = |tables: &[&str], message: String| {
        let is_blind = tables.iter().any(|table| needed.contains(table));
        missing.push(Missing { message, is_blind });
    };
    let reads = |tables: &[&str]| tables.iter().any(|table| all.contains(table));

    let clones = ["clone_groups", "clone_instances", "clone_token_streams"];
    if reads(&clones) && meta(db, "clones_enabled")?.as_deref() != Some("1") {
        add(&clones, NO_CLONES.to_owned());
    }
    if reads(&["coverage"]) && !has_rows(db, "SELECT 1 FROM coverage")? {
        add(&["coverage"], NO_COVERAGE.to_owned());
    }
    if reads(&["file_churn"]) && !has_rows(db, "SELECT 1 FROM file_churn")? {
        add(&["file_churn"], no_history(db, config)?);
    }
    let packages = ["declared_packages", "package_mentions"];
    let manifests = if reads(&packages) { Some(Manifests::read(db)?) } else { None };
    if manifests.as_ref().is_some_and(|manifests| manifests.readable == 0) {
        add(&packages, NO_MANIFEST.to_owned());
    }
    if reads(&["file_churn"])
        && let Some(lines) = lines_in(question.sql)
        && let Some(message) = why_no_lines(db)?
    {
        let is_blind = lines == Lines::Used
            && needed.contains("file_churn")
            && question.recipe_id() != "churn-complexity";
        missing.push(Missing { message, is_blind });
    }
    let kind = if question.recipe_id() == "rule-violations" { question.text("kind") } else { "" };
    if let Some(message) = no_rules(db, &needed, kind)? {
        missing.push(Missing { message, is_blind: true });
    }
    let mut remark = |message| missing.push(Missing { message, is_blind: false });
    if reads(&["coverage"]) {
        outdated_coverage(db)?.into_iter().for_each(&mut remark);
    }
    if reads(&["framework_entry_files", "unlinked_files"]) {
        unmatched_entry_files(db)?.into_iter().for_each(&mut remark);
    }
    if let Some(Manifests { readable: 1.., broken }) = &manifests
        && reads(&["declared_packages"])
        && !broken.is_empty()
    {
        remark(format!(
            "Codemap can't read {}, so the packages declared there are missing in this answer. Fix the JSON.",
            first_files(broken)
        ));
    }
    if reads(&["package_mentions"]) {
        not_installed(db)?.into_iter().for_each(&mut remark);
    }
    if question.recipe_id() == "index-summary" {
        repositories_left_out(config, None).into_iter().for_each(&mut remark);
    }
    if !is_default_include(&config.include) && !has_rows(db, "SELECT 1 FROM files")? {
        missing.push(Missing { message: no_match_message(&config.include), is_blind: true });
    }
    if EXPORT_RECIPES.contains(&question.recipe_id()) {
        missing.extend(unreadable_exports(db)?);
    }
    missing.extend(unfollowed::find(question, db)?);
    Ok(missing)
}

fn outdated_coverage(db: &Connection) -> rusqlite::Result<Option<String>> {
    let files: Vec<String> = db
        .prepare(&format!("{OUTDATED_FILES} ORDER BY path"))?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    let (have, their) = if files.len() == 1 { ("has", "its") } else { ("have", "their") };
    Ok((!files.is_empty()).then(|| {
        format!(
            "{} {have} changed since coverage was measured, so {their} numbers may be those of older code. Run the tests with coverage again, then `codemap ingest-coverage <report>`.",
            first_files(&files)
        )
    }))
}

struct Manifests {
    readable: usize,
    broken: Vec<String>,
}

impl Manifests {
    fn read(db: &Connection) -> rusqlite::Result<Self> {
        let sql = "SELECT path, path IN (SELECT declared_in FROM package_entries) FROM files
                   WHERE path = 'package.json' OR path GLOB '*/package.json' ORDER BY path";
        let mut manifests = Self { readable: 0, broken: Vec::new() };
        let mut statement = db.prepare(sql)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            if row.get(1)? {
                manifests.readable += 1;
            } else {
                manifests.broken.push(row.get(0)?);
            }
        }
        Ok(manifests)
    }
}

fn not_installed(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let sql = "SELECT count(*), count(*) FILTER (WHERE has_no_commands),
                 count(*) FILTER (WHERE has_unknown_peers)
               FROM (
                 SELECT max(commands IS NULL) AS has_no_commands,
                   max(required_peers IS NULL) AS has_unknown_peers
                 FROM declared_packages GROUP BY declared_in, package
               )";
    let count = |row: &rusqlite::Row, at| -> rusqlite::Result<usize> {
        Ok(usize::try_from(row.get::<_, i64>(at)?).unwrap_or_default())
    };
    let [declared, missing, unknown_peers] =
        db.query_row(sql, [], |row| Ok([count(row, 0)?, count(row, 1)?, count(row, 2)?]))?;
    let mut messages = Vec::new();
    if missing > 0 {
        messages.push(format!(
            "{} of {} declared packages aren't installed, so their commands aren't known. A script that runs such a command is not counted as a use, unless the command has the name of the package. Install them, then ask again.",
            js::with_commas(missing),
            js::with_commas(declared)
        ));
    }
    if unknown_peers > 0 {
        let are = if unknown_peers == 1 { "package is" } else { "packages are" };
        messages.push(format!(
            "{} declared {are} neither installed nor in a lockfile that says which peers they need, so the list can name a package that one of them needs. Such rows say \"peers not checked\". Install the packages, then ask again.",
            js::with_commas(unknown_peers)
        ));
    }
    Ok(messages)
}

fn unmatched_entry_files(db: &Connection) -> rusqlite::Result<Option<String>> {
    let sql = "SELECT format('\"%s\"', glob) FROM entry_file_globs AS entry
               WHERE NOT EXISTS (SELECT 1 FROM files WHERE path GLOB entry.glob) ORDER BY glob";
    let globs = texts(db, sql)?;
    let (patterns, matches, them) = match globs.len() {
        0 => return Ok(None),
        1 => ("pattern", "matches", "it"),
        _ => ("patterns", "match", "them"),
    };
    Ok(Some(format!(
        "The \"entryFiles\" {patterns} {} {matches} no indexed file. Fix or remove {them} in the Codemap config.",
        globs.join(", ")
    )))
}

/// `contents`, `no-lines`, `names` or `commits`: how much of the history is in
/// the index.
fn history_detail(db: &Connection) -> rusqlite::Result<Option<String>> {
    let fingerprint = meta(db, "churn_config_fingerprint")?;
    Ok(fingerprint.and_then(|text| text.rsplit('|').next().map(str::to_owned)))
}

fn no_history(db: &Connection, config: &Config) -> rusqlite::Result<String> {
    if let Some(file) = &config.churn.file {
        let problem = if file.exists() {
            "gave no rows (run `codemap` to see why)"
        } else {
            "does not exist"
        };
        return Ok(format!(
            "The configured churn file {} {problem}, so this answer says nothing about changes. Correct or remove \"churn.file\" in the Codemap config, then ask again.",
            file.display()
        ));
    }
    Ok(if history_detail(db)?.as_deref() == Some("commits") {
        format!(
            "This clone lacks the file lists of old commits, so Codemap didn't read the Git history and this answer says nothing about changes. To read it, {COMPLETE_CLONE}. Or {LOAD_HISTORY}."
        )
    } else {
        format!(
            "The index has no Git history, so this answer says nothing about changes. Run Codemap in a Git repository, or {LOAD_HISTORY}."
        )
    })
}

fn why_no_lines(db: &Connection) -> rusqlite::Result<Option<String>> {
    let sql = "SELECT DISTINCT source = 'git' FROM file_churn
               WHERE lines_added IS NULL OR lines_removed IS NULL";
    let is_git: Vec<bool> =
        db.prepare(sql)?.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
    let detail = if is_git.contains(&true) { history_detail(db)? } else { None };
    let (reason, remedy) = match detail.as_deref() {
        Some("no-lines") => (
            "that is off by default to keep a full index fast",
            r#"set "churn": { "lines": true } in the Codemap config, then run `codemap`"#,
        ),
        Some("names") => ("this clone lacks the contents of old files", COMPLETE_CLONE),
        _ if is_git.contains(&false) => (
            "the loaded churn file doesn't have them for every file",
            "add `lines_added` and `lines_removed` to it and load it again",
        ),
        _ => return Ok(None),
    };
    Ok(Some(format!(
        "Added and removed lines are not measured in this answer (null), because {reason}. Commit counts and dates are not affected. To measure the lines, {remedy}."
    )))
}

#[derive(PartialEq, Eq)]
enum Lines {
    Used,
    /// Only by a `SELECT *`.
    Shown,
}

fn lines_in(sql: &str) -> Option<Lines> {
    static USED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\blines_(?:added|removed)\b").expect("a valid pattern"));
    static SHOWN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)(?:^|[.,] |\b(?:DISTINCT|ALL) )\* .*\bfile_churn\b")
            .expect("a valid pattern")
    });
    static SELECT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\bSELECT ").expect("a valid pattern"));
    let text = sql::tokens(sql).join(" ");
    if USED.is_match(&text) {
        return Some(Lines::Used);
    }
    SELECT.split(&text).any(|select| SHOWN.is_match(select)).then_some(Lines::Shown)
}

/// `kind` is the one that somebody asked for, or `""`.
fn no_rules(
    db: &Connection,
    tables: &FxHashSet<&str>,
    kind: &str,
) -> rusqlite::Result<Option<String>> {
    if !kind.is_empty() && !RULES.iter().any(|rules| rules.kind == kind) {
        let kinds = RULES.map(|rules| rules.kind).join(", ");
        return Ok(Some(format!(
            "\"{kind}\" is no kind of rule, so this answer is empty. The kinds are {kinds}."
        )));
    }
    let is_read =
        |rules: &&Rules| tables.contains(rules.table) && (kind.is_empty() || kind == rules.kind);
    let read: Vec<&Rules> = RULES.iter().filter(is_read).collect();
    for rules in &read {
        if has_rows(db, rules.find)? {
            return Ok(None);
        }
    }
    let missing = match read[..] {
        [] => return Ok(None),
        [one] => one.missing,
        _ => "No rules are configured",
    };
    let mut options: Vec<&str> = read.iter().map(|rules| rules.option).collect();
    options.dedup();
    Ok(Some(format!(
        "{missing}, so this answer says nothing about the code. Add {} to the Codemap config; the next index run reads them.",
        options.join(" or ")
    )))
}

fn unreadable_exports(db: &Connection) -> rusqlite::Result<Option<Missing>> {
    const FILES: &str = r#"
        SELECT r.file_path
        FROM "references" r JOIN bindings b ON b.reference_id = r.id
        WHERE r.name = 'exports' AND r.kind = 'value'
          AND b.resolution_kind IN ('global', 'unresolved')
        UNION
        SELECT r.file_path
        FROM "references" r
        JOIN "references" m ON m.name = 'module' AND m.file_path = r.file_path
          AND m.kind = 'value' AND m.line_start = r.line_start
          AND m.column_end = r.column_start - 1
        JOIN bindings b ON b.reference_id = m.id
        WHERE r.name = 'exports' AND r.kind = 'member'
          AND b.resolution_kind IN ('global', 'unresolved')
        ORDER BY 1"#;
    let no_configs = |mut files: Vec<String>| {
        files.retain(|file| !is_tool_config(file));
        files
    };
    let files = no_configs(texts(db, FILES)?);
    if files.is_empty() {
        return Ok(None);
    }
    let readable = no_configs(texts(db, "SELECT DISTINCT file_path FROM exports")?).len();
    let verb = if files.len() == 1 { "file exports" } else { "files export" };
    Ok(Some(Missing {
        message: format!(
            "{} {verb} with `module.exports` or `exports.name`, which Codemap can't read, so what they export is missing here: {}. `codemap affected` still follows their imports. To get their exports too, write them with ES `export`.",
            files.len(),
            first_files(&files)
        ),
        is_blind: files.len() > readable,
    }))
}

/// `.eslintrc.js`, `jest.config.cjs`
fn is_tool_config(file: &str) -> bool {
    let name = file.rsplit('/').next().unwrap_or(file);
    let Some((stem, ending)) = name.rsplit_once('.') else {
        return false;
    };
    let ending = ending.strip_prefix(['c', 'm']).unwrap_or(ending);
    let is_config = |stem: &str| {
        stem.len() > 1 && stem.starts_with('.')
            || stem.strip_suffix(".config").is_some_and(|name| !name.is_empty())
    };
    matches!(ending, "js" | "ts") && is_config(stem)
}
