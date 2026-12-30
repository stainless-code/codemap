use std::sync::Arc;

use codemap_db::rusqlite::{self, Connection, params};
use codemap_db::{meta, set_meta};
use codemap_project::Config;
use rustc_hash::FxHashSet;

use super::history::{self, Detail, Outcome};
use super::{Churn, Stored, insert, settings_of, since_of};
use crate::Line;
use crate::run::Problem;

/// Brings `file_churn` up to date after an update. An edit changes nothing of
/// the history, so only new commits count, and files that the index didn't have.
///
/// `false` if that failed, so that the next run tries again.
pub(crate) fn update(
    db: &Connection,
    config: &Config,
    commit: &str,
    added: &FxHashSet<String>,
    report: &mut dyn FnMut(Line),
) -> Result<bool, Problem> {
    if config.churn.file.is_none() {
        if commit.is_empty() {
            delete_those_of_a_file(db)?;
            return Ok(true);
        }
        if let Some(is_current) = add(db, config, commit, added, report)? {
            return Ok(is_current);
        }
    }
    read_all(db, config, report)
}

/// Nothing if all rows have to be made anew.
fn add(
    db: &Connection,
    config: &Config,
    commit: &str,
    added: &FxHashSet<String>,
    report: &mut dyn FnMut(Line),
) -> Result<Option<bool>, Problem> {
    let (root, since) = (&config.root, since_of(config));
    let detail = Detail::of(root, config.churn.lines);
    let settings = settings_of(config.churn.half_life_days, since, detail.name());
    let is_only_from_git: bool = db.query_row(
        "SELECT EXISTS (SELECT 1 FROM file_churn)
           AND NOT EXISTS (SELECT 1 FROM file_churn WHERE source <> 'git')",
        [],
        |row| row.get(0),
    )?;
    let Some(last) = meta(db, "churn_indexed_commit")? else { return Ok(None) };
    if !is_only_from_git || meta(db, "churn_config_fingerprint")? != Some(settings) {
        return Ok(None);
    }
    let mut files = added.clone();
    if last != commit {
        // A new commit can move the place from which the history counts.
        if since.is_some() {
            return Ok(None);
        }
        let Some((head, day)) = history::head(root) else { return Ok(None) };
        let Some(changed) = history::changed_since(root, &last, &head, &paths(db)?) else {
            return Ok(None);
        };
        files.extend(changed);
        if meta(db, "churn_indexed_day")? != Some(day.to_string()) {
            weigh_again(db, day, config.churn.half_life_days)?;
        }
        set_meta(db, "churn_indexed_commit", &head)?;
        set_meta(db, "churn_indexed_day", &day.to_string())?;
    }
    if files.is_empty() {
        return Ok(Some(true));
    }
    let Outcome::Read(history) = history::read(root, since, config.churn.lines, &files, true)
    else {
        return Ok(Some(false));
    };
    if history.detail != detail {
        // Git lacks something that the other files were counted with.
        return Ok(None);
    }
    let list = files.iter().map(String::as_str).collect::<serde_json::Value>().to_string();
    db.execute(
        "DELETE FROM file_churn WHERE file_path IN (SELECT value FROM json_each(?))",
        [list],
    )?;
    let rows = history.rows(config.churn.half_life_days);
    insert(db, &rows, "git")?;
    if !rows.is_empty() {
        let count = rows.len();
        let total: i64 = db.query_row("SELECT count(*) FROM file_churn", [], |row| row.get(0))?;
        report(Line::Detail(format!("[churn] file_churn merged: {count} files ({total} total)")));
    }
    Ok(Some(true))
}

/// If nothing can be read, the rows from Git stay as they are. Those of a file
/// don't, because that file no longer says so.
fn read_all(
    db: &Connection,
    config: &Config,
    report: &mut dyn FnMut(Line),
) -> Result<bool, Problem> {
    db.execute_batch(
        "SAVEPOINT churn;
         DELETE FROM file_churn; DELETE FROM meta WHERE key LIKE 'churn~_%' ESCAPE '~';",
    )?;
    let stored = Churn::start(config, Arc::new(paths(db)?))?.store(db, config, report)?;
    let is_empty: bool =
        db.query_row("SELECT NOT EXISTS (SELECT 1 FROM file_churn)", [], |row| row.get(0))?;
    if stored != Stored::AsWanted && is_empty {
        db.execute_batch("ROLLBACK TO churn")?;
        if stored == Stored::NotAsWanted {
            delete_those_of_a_file(db)?;
        }
    }
    db.execute_batch("RELEASE churn")?;
    Ok(stored == Stored::AsWanted)
}

fn delete_those_of_a_file(db: &Connection) -> rusqlite::Result<()> {
    db.execute("DELETE FROM file_churn WHERE source = 'config'", []).map(drop)
}

fn paths(db: &Connection) -> rusqlite::Result<FxHashSet<String>> {
    db.prepare("SELECT path FROM files")?.query_map([], |row| row.get(0))?.collect()
}

/// A commit counts less the older it is, and the day of the last one is another.
fn weigh_again(db: &Connection, day: i64, half_life_days: f64) -> rusqlite::Result<()> {
    let rows = db
        .prepare("SELECT file_path, commit_days, weighted_commits, churn_trend FROM file_churn")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
        .collect::<rusqlite::Result<Vec<(String, String, f64, Option<String>)>>>()?;
    let mut update = db.prepare(
        "UPDATE file_churn SET weighted_commits = ?, churn_trend = ? WHERE file_path = ?",
    )?;
    for (path, days, old_weight, old_trend) in rows {
        let days: Vec<i64> = serde_json::from_str(&days).unwrap_or_default();
        let (weight, trend) = history::weigh(&days, day, half_life_days);
        #[expect(clippy::float_cmp, reason = "the same calculation gives the same number")]
        if weight != old_weight || trend != old_trend.as_deref() {
            update.execute(params![weight, trend, path])?;
        }
    }
    Ok(())
}
