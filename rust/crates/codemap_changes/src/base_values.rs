//! `codemap query --base`: what a recipe measured where the change starts.

use codemap_commits::{
    Base, Location, OldSettings, Place, changed_to_working_tree, merge_base, moved_paths,
    unusable_config,
};
use codemap_project::{Config, Refusal};
use codemap_query::{Measured, Question, why_no_base};
use serde_json::Value;

use crate::then::Then;

/// What each thing measured, as a JSON list.
///
/// Every entry has `path`, `name` and `value`, with the path that the file has
/// now. `question` is the recipe, `name` a branch, tag or commit.
/// `prepare` can make the index of the base before it is opened.
pub fn base_values(
    question: Question,
    measured: &Measured,
    config: &Config,
    location: Location,
    name: &str,
    prepare: impl FnOnce(&Base) -> Result<(), String>,
    warn: &mut dyn FnMut(&str),
) -> Result<String, String> {
    if let Some(reason) = why_no_base(question.sql) {
        let id = question.recipe.map_or("", |recipe| &recipe.id);
        return Err(format!("codemap: recipe \"{id}\" has no base value: {reason}."));
    }
    let commit = merge_base(&config.root, name).map_err(|problem| format!("codemap: {problem}"))?;
    let old = OldSettings::read(location, &commit, warn).map_err(|reason| {
        format!("codemap: no base value: {}", unusable_config(&commit, &reason))
    })?;
    let changed = config
        .user
        .changed_since(&old.user, &config.root, &config.state_dir)
        .map_err(|Refusal(reason)| reason)?;
    if !changed.is_empty() {
        return Err(format!(
            "codemap: no base value: the merge base {} has other settings ({}), so the values can't be compared.",
            commit.get(..10).unwrap_or(&commit),
            changed.join(", ")
        ));
    }

    prepare(&Base { config, commit: &commit, user: &old.user, with_all_files: false })?;
    let of_base = |Refusal(reason)| format!("codemap: {reason}");
    let with_all_files = question.reads_all_files();
    let base = Base { config, commit: &commit, user: &old.user, with_all_files };
    let Then { index, files } = Then::open(&base).map_err(of_base)?;
    if let Some(warning) = index.warning() {
        warn(&warning);
    }
    let sql = measured.base_sql();
    let question = Question {
        rows_sql: Some((&sql, &[])),
        files: files.as_deref(),
        may_have_no_files: true,
        ..question
    }
    .prepare(&index.db, &index.config)?;
    if let Some(reason) = question.why_not_measured()? {
        return Err(format!("codemap: no base value. {reason}"));
    }
    let rows = question.rows()?.into_objects();

    let place = Place { root: &config.root, state_dir: &config.state_dir };
    let changed = changed_to_working_tree(place, &commit).map_err(|Refusal(reason)| reason)?;
    let moved = moved_paths(&changed.files);
    let values = rows.into_iter().map(|mut row| {
        let mut path = row.get_mut("path").map_or(Value::Null, Value::take);
        if let Some(now) = path.as_str().and_then(|path| moved.get(path)) {
            path = now.as_str().into();
        }
        let mut rest = ["name", "value"].map(|column| row.get_mut(column).map(Value::take));
        Value::from_iter([path, rest[0].take().into(), rest[1].take().into()])
    });
    Ok(values.collect::<Value>().to_string())
}
