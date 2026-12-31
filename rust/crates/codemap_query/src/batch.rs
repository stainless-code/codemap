//! Several statements at once: `codemap query batch` and the tool
//! `query_batch`.

use codemap_answers::{ErrorAnswer, sql};
use codemap_db::rusqlite::Connection;
use codemap_project::Config;
use codemap_text::js;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Deserialize;

use crate::as_json::Shape;
use crate::changed::files_changed_since;
use crate::groups::{GroupBy, group_rows};
use crate::question::Question;

#[derive(Clone, Debug, Deserialize)]
pub struct Batch {
    statements: Vec<Statement>,
    /// For the statements that don't say it themselves.
    #[serde(flatten)]
    options: Options,
}

#[derive(Clone, Debug, Default, Deserialize)]
struct Options {
    summary: Option<bool>,
    changed_since: Option<String>,
    group_by: Option<GroupBy>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
enum Statement {
    Sql(String),
    WithOptions {
        sql: String,
        #[serde(flatten)]
        options: Options,
    },
}

/// One answer for each statement.
#[derive(Clone, Debug, Default)]
pub struct Answers {
    /// Each is JSON.
    pub texts: Vec<String>,
    /// What the answers don't know, each once.
    pub messages: Vec<String>,
}

type ChangedFiles = FxHashMap<String, Result<FxHashSet<String>, String>>;

impl Batch {
    pub fn reads_churn(&self) -> bool {
        self.parts().any(|(sql, _)| sql::reads_churn(sql))
    }

    /// A statement that fails doesn't stop the others. On a server, each answer
    /// may have `most_megabytes`.
    pub fn answer(
        &self,
        db: &Connection,
        config: &Config,
        most_megabytes: Option<usize>,
    ) -> Answers {
        let mut answers = Answers::default();
        let mut changed_files = ChangedFiles::default();
        for (sql, own) in self.parts() {
            let options = own.or(&self.options);
            let answer = answer(sql, &options, &mut changed_files, db, config, most_megabytes);
            let text = answer.map(|(text, messages)| {
                for message in messages {
                    if !answers.messages.contains(&message) {
                        answers.messages.push(message);
                    }
                }
                text
            });
            answers.texts.push(text.unwrap_or_else(|error| js::stringify(&ErrorAnswer { error })));
        }
        answers
    }

    fn parts(&self) -> impl Iterator<Item = (&str, Options)> {
        self.statements.iter().map(|statement| match statement {
            Statement::Sql(sql) => (&**sql, Options::default()),
            Statement::WithOptions { sql, options } => (&**sql, options.clone()),
        })
    }
}

impl Options {
    fn or(self, others: &Self) -> Self {
        Self {
            summary: self.summary.or(others.summary),
            changed_since: self.changed_since.or_else(|| others.changed_since.clone()),
            group_by: self.group_by.or(others.group_by),
        }
    }
}

fn answer(
    sql: &str,
    options: &Options,
    changed_files: &mut ChangedFiles,
    db: &Connection,
    config: &Config,
    most_megabytes: Option<usize>,
) -> Result<(String, Vec<String>), String> {
    let changed_files = match &options.changed_since {
        Some(since) => {
            let find = || files_changed_since(since, config);
            let files = changed_files.entry(since.clone()).or_insert_with(find);
            Some(files.as_ref().map_err(Clone::clone)?)
        }
        None => None,
    };
    let question = Question { sql, changed_files, most_megabytes, ..Question::default() }
        .prepare(db, config)?;
    let notices = question.notices()?;
    let is_measured = notices.not_measured.is_none();
    let is_summary = options.summary == Some(true);
    // Only a recipe leaves something out, and here there are none.
    let shape = Shape { actions: &[], left_out: None, is_measured, is_summary };
    let rows = question.rows()?;
    let text = if let Some(by) = options.group_by {
        let groups = group_rows(rows.into_objects(), by, &config.root, None)?;
        js::stringify(&shape.groups(by, groups))
    } else if is_summary {
        js::stringify(&shape.count(rows.len()))
    } else {
        rows.to_json()
    };
    Ok((text, notices.messages))
}
