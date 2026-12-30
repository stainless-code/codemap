//! The places of a text in all files, as rows of `hits`.

use codemap_answers::sql;
use codemap_db::HITS;
use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection, OptionalExtension, params};
use codemap_mentions::Problem;
use codemap_project::{Config, Included, Refusal, paths};
use codemap_search::EntryAround;
use codemap_search::text::{Answer, Limit, Request, describe_gaps, search};
use codemap_text::js;
use rustc_hash::FxHashMap;

use super::while_writable;
use crate::Question;
use crate::notices::first_files;

const INSERT: &str = "
    INSERT INTO temp.hits VALUES (
      ?1, ?2, ?3, ?4,
      CASE WHEN EXISTS (SELECT 1 FROM test_files WHERE path = ?1) THEN 'tests' ELSE ?5 END,
      ?6,
      (SELECT min(id) FROM symbols
       WHERE name = ?7 AND kind = ?8 AND file_path = ?1 AND line_start = ?9 AND line_end = ?10)
    )";

/// Gives what the search left out.
pub(super) fn add(
    question: &Question,
    db: &Connection,
    config: &Config,
) -> Result<Vec<String>, Problem> {
    let reads_hits = sql::reads(question.sql, "hits");
    if question.search.is_some() && !reads_hits {
        return Err(Problem::Project(Refusal(
            "The places of the text are in the table `hits`, and this SQL doesn't read it. Add `FROM hits`, or leave the text out.".to_owned(),
        )));
    }
    // Those of the question before this one.
    let drop_old = || db.execute_batch("DROP TABLE IF EXISTS temp.hits");
    let Some(request) = question.search.cloned().or_else(|| search_of_recipe(question)) else {
        while_writable(db, drop_old)?;
        return Ok(Vec::new());
    };
    if !reads_hits {
        return Ok(Vec::new());
    }
    let may_have_no_files = question.may_have_no_files;
    let request = Request {
        limit: Limit::All,
        bounds: question.search_bounds.cloned(),
        as_rows: true,
        files: question.files.map(<[String]>::to_vec),
        may_have_no_files,
        ..request
    };
    let answer = search(config, Some(db), &request)?;
    let mut gaps = Vec::new();
    if let Some(folder) = &request.in_path
        && may_have_no_files
        && answer.searched_files == 0
    {
        gaps.push(format!("No text file in \"{folder}\"."));
    }
    gaps.extend(describe_gaps(&answer));
    let newer = newer_files(db, &answer)?;
    while_writable(db, || {
        drop_old()?;
        db.execute_batch(HITS)?;
        insert(db, &answer, &newer)
    })?;
    gaps.extend(newer_notice(config, &newer));
    Ok(gaps)
}

fn search_of_recipe(question: &Question) -> Option<Request> {
    let is_on = |name: &str| match question.value(name) {
        Some(Value::Integer(value)) => *value != 0,
        Some(Value::Text(text)) => !text.is_empty(),
        _ => false,
    };
    let text = match question.value("text")? {
        Value::Text(text) => text.clone(),
        Value::Integer(number) => number.to_string(),
        Value::Real(number) => js::number(*number),
        Value::Null | Value::Blob(_) => return None,
    };
    let folder = question.text("in");
    Some(Request {
        texts: vec![text],
        regex: is_on("regex"),
        ignore_case: is_on("ignore_case"),
        whole_word: is_on("whole_word"),
        in_path: (!folder.is_empty()).then(|| folder.to_owned()),
        ..Request::default()
    })
}

/// Files with hits that the index knows in another state, and whether it knows
/// them at all.
fn newer_files(db: &Connection, answer: &Answer) -> rusqlite::Result<FxHashMap<String, bool>> {
    let mut hash = db.prepare("SELECT content_hash FROM files WHERE path = ?")?;
    let mut newer = FxHashMap::default();
    for (path, now) in &answer.hashes {
        let known: Option<String> = hash.query_row([path], |row| row.get(0)).optional()?;
        if known.as_ref() != Some(now) {
            newer.insert(path.clone(), known.is_some());
        }
    }
    Ok(newer)
}

fn insert(
    db: &Connection,
    answer: &Answer,
    newer: &FxHashMap<String, bool>,
) -> rusqlite::Result<()> {
    let mut statement = db.prepare(INSERT)?;
    for hit in &answer.hits {
        let symbol = hit.symbol.as_ref();
        let indexed = match symbol.map(|symbol| (symbol, &symbol.indexed_as)) {
            None | Some((_, Some(EntryAround::Module))) => None,
            Some((symbol, None)) => Some(symbol),
            Some((_, Some(EntryAround::Symbol(around)))) => Some(&**around),
        };
        let indexed = indexed.filter(|_| !newer.contains_key(&hit.file_path));
        statement.execute(params![
            hit.file_path,
            hit.line_start,
            hit.column_start,
            hit.text,
            hit.section.name(),
            symbol.map(|symbol| &symbol.name),
            indexed.map(|symbol| &symbol.name),
            indexed.map(|symbol| &symbol.kind),
            indexed.map(|symbol| symbol.line_start),
            indexed.map(|symbol| symbol.line_end),
        ])?;
    }
    Ok(())
}

fn newer_notice(config: &Config, newer: &FxHashMap<String, bool>) -> Option<String> {
    let included = Included::new(config);
    let belongs_in_index = |path: &String| {
        included.takes(path) && !paths::is_excluded(path, &config.exclude_dir_names)
    };
    let mut files: Vec<String> = newer
        .iter()
        .filter(|(path, is_indexed)| **is_indexed || belongs_in_index(path))
        .map(|(path, _)| path.clone())
        .collect();
    files.sort_unstable();
    let are_newer = match files.len() {
        0 => return None,
        1 => "1 file is".to_owned(),
        many => format!("{} files are", js::with_commas(many)),
    };
    Some(format!(
        "{are_newer} newer than the index, so `symbol_id` is NULL there ({}). `codemap` updates the index.",
        first_files(&files)
    ))
}
