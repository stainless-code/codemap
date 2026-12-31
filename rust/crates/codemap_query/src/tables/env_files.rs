//! `env_file_variables`: which variables files such as `.env.example` name. Their
//! values can be secret, so nothing here keeps or shows one.

use codemap_answers::sql;
use codemap_db::ENV_FILE_VARIABLES;
use codemap_db::rusqlite::Connection;
use codemap_mentions::Problem;
use codemap_project::Config;
use codemap_search::text::{Limit, Request, search};

use super::while_writable;
use crate::Question;

/// `.env`, `.env.production` and `docker.env`, as far as Git doesn't ignore them.
const FILES: &str = "**/{.env,.env.*,*.env}";
const VARIABLE: &str = r"^\s*(?:export\s+)?[A-Za-z_]\w*\s*=";

/// Reads them again for each question, because the index doesn't know when one
/// changes.
pub(super) fn add(question: &Question, db: &Connection, config: &Config) -> Result<(), Problem> {
    if !sql::reads(question.sql, "env_file_variables") {
        return Ok(());
    }
    let request = Request {
        texts: vec![VARIABLE.to_owned()],
        regex: true,
        in_path: Some(FILES.to_owned()),
        limit: Limit::All,
        files: question.files.map(<[String]>::to_vec),
        may_have_no_files: true,
        bounds: question.search_bounds.cloned(),
        ..Request::default()
    };
    let answer = search(config, None, &request)?;
    while_writable(db, || {
        db.execute_batch("DROP TABLE IF EXISTS temp.env_file_variables")?;
        db.execute_batch(ENV_FILE_VARIABLES)?;
        let mut insert = db.prepare("INSERT INTO temp.env_file_variables VALUES (?, ?, ?)")?;
        for hit in &answer.hits {
            if let Some(name) = name_in(&hit.text) {
                insert.execute((name, &hit.file_path, hit.line_start))?;
            }
        }
        Ok(())
    })
}

/// `PORT` in `export PORT=80`
fn name_in(line: &str) -> Option<&str> {
    let name = line.split('=').next()?.trim_ascii();
    Some(name.strip_prefix("export").map_or(name, |rest| {
        if rest.starts_with([' ', '\t']) { rest.trim_ascii_start() } else { name }
    }))
}
