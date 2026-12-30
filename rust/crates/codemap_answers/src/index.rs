use std::fmt;
use std::path::PathBuf;

use codemap_db::rusqlite::{self, Connection};
use codemap_project::{Config, Refusal};

use crate::errors;
use crate::freshness::{Coverage, Freshness, State};

/// The index of a project, open for reading.
pub struct Index {
    pub db: Connection,
    /// Say it with the answer: [`Freshness::notes`], or as JSON.
    pub freshness: Freshness,
}

/// Why an index can't answer.
#[derive(Debug)]
pub enum Unusable {
    Absent,
    /// Another version of codemap wrote it.
    Old,
    /// Its first run was stopped.
    Unfinished,
    /// Locked or damaged.
    Unreadable {
        reader: String,
        database: PathBuf,
        reason: String,
    },
}

impl Index {
    /// `reader` names who asks, for the texts: `codemap show` or `This query`.
    ///
    /// An index of some files only is opened too. Who needs all of them asks
    /// [`Coverage::check`].
    pub fn open(config: &Config, reader: &str) -> Result<Self, Unusable> {
        if !config.database.exists() {
            return Err(Unusable::Absent);
        }
        Self::look(config).unwrap_or_else(|error| {
            Err(Unusable::Unreadable {
                reader: reader.to_owned(),
                database: config.database.clone(),
                reason: errors::message(&error),
            })
        })
    }

    fn look(config: &Config) -> rusqlite::Result<Result<Self, Unusable>> {
        let db = codemap_db::open_read_only(&config.database)?;
        db.execute_batch("PRAGMA query_only = 1")?;
        if codemap_db::is_outdated(&db)? {
            return Ok(Err(Unusable::Old));
        }
        if !db.table_exists(None, "files")? {
            return Ok(Err(Unusable::Absent));
        }
        let Some(state) = codemap_db::meta(&db, "index_coverage")? else {
            return Ok(Err(Unusable::Unfinished));
        };
        let state = if state == "partial" { State::Partial } else { State::Full };
        let coverage = Coverage::read(&db, state)?;
        let freshness = Freshness::read(&db, &config.root, coverage)?;
        Ok(Ok(Self { db, freshness }))
    }
}

impl fmt::Display for Unusable {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Absent => formatter.write_str("There is no index. Run `codemap --full`."),
            Self::Old => {
                formatter.write_str("The index is from an older build. Run `codemap --full`.")
            }
            Self::Unfinished => formatter.write_str(
                "The index is not complete, because its first run did not finish. Run `codemap --full`.",
            ),
            Self::Unreadable { reader, database, reason } => write!(
                formatter,
                "{reader} could not read the index ({}): {reason}. A locked or damaged index cannot answer a whole-index read — retry once it is free, or rebuild it with `codemap --full`.",
                database.display()
            ),
        }
    }
}

impl std::error::Error for Unusable {}

impl From<Unusable> for Refusal {
    fn from(problem: Unusable) -> Self {
        Self(problem.to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use codemap_project::config::Overrides;
    use tempfile::TempDir;

    use super::*;

    /// A project whose index has a schema and this `meta`.
    fn project(meta: &[(&str, &str)]) -> (TempDir, Config) {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        let config = Config::load(root, root, None, &Overrides::default(), &mut |_| ()).unwrap();
        let db = codemap_db::open(&config.database).unwrap();
        codemap_db::create_tables(&db).unwrap();
        for (key, value) in meta {
            codemap_db::set_meta(&db, key, value).unwrap();
        }
        (folder, config)
    }

    fn refusal(config: &Config) -> String {
        Index::open(config, "A test").err().unwrap().to_string()
    }

    #[test]
    fn says_why_an_index_cannot_answer() {
        let (_folder, config) = project(&[]);
        assert!(refusal(&config).contains("its first run did not finish"));

        let (_folder, config) = project(&[("index_coverage", "full"), ("schema_version", "1")]);
        assert_eq!(refusal(&config), "The index is from an older build. Run `codemap --full`.");

        fs::write(
            &config.database,
            "This is no index, but long enough to be read as one.".repeat(99),
        )
        .unwrap();
        let text = refusal(&config);
        assert!(text.starts_with("A test could not read the index ("), "{text}");
        assert!(text.contains("): file is not a database. A locked or damaged"), "{text}");

        fs::remove_file(&config.database).unwrap();
        assert_eq!(refusal(&config), "There is no index. Run `codemap --full`.");
    }

    #[test]
    fn a_locked_index_says_so() {
        let (_folder, config) = project(&[("index_coverage", "full")]);
        let other = Connection::open(&config.database).unwrap();
        other
            .execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; DELETE FROM meta;")
            .unwrap();
        let text = refusal(&config);
        assert!(text.contains("SQLite database is locked (SQLITE_BUSY)."), "{text}");
    }

    #[test]
    fn a_part_of_the_project_is_opened_but_does_not_count_as_all() {
        let (_folder, config) = project(&[
            ("index_coverage", "partial"),
            ("index_coverage_files", r#"["a.ts"]"#),
            ("index_coverage_anchors", r#"["w","x","y","z"]"#),
            ("index_coverage_include_set", "7"),
        ]);
        let Freshness { coverage, warning, .. } =
            &Index::open(&config, "A test").unwrap().freshness;
        assert_eq!(
            warning.as_deref(),
            Some(
                "Index coverage is partial — 1 of 7 files indexed; scoped to w, x, y and 1 more; run `codemap` for a full index before trusting a whole-repo answer."
            )
        );
        assert_eq!(
            coverage.check("A test").unwrap_err().0,
            "A test reads the whole index, but the index is partial — 1 of 7 files (scoped to w, x, y, z) — so the answer would be incomplete. Run `codemap --full` for a complete index."
        );
    }
}
