//! Files of a language at level 1.
//!
//! The index has what is in them, but not where their imports lead and what
//! their names mean. An answer that needs those must say so, because an empty
//! list would look like good news.

use std::fmt;

use codemap_text::js;
use rusqlite::{Connection, OptionalExtension};

/// Ends the condition for a path that such a file doesn't have.
pub const PATHS: &str = "(SELECT path FROM structure_only_files)";

/// `files.language`, how people write it, and the endings of its files.
const LANGUAGES: [(&str, &str, &[&str]); 1] = [("python", "Python", &["py", "pyi"])];

/// How many there are: `2,943 Python files`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Unfollowed(Vec<(&'static str, usize)>);

impl Unfollowed {
    /// Those whose path starts with `prefix`. Nothing without one.
    pub fn below(db: &Connection, prefix: &str) -> rusqlite::Result<Option<Self>> {
        let mut find = db.prepare_cached(
            "SELECT f.language, count(*)
             FROM structure_only_files s CROSS JOIN files f ON f.path = s.path
             WHERE substr(f.path, 1, length(?1)) = ?1
             GROUP BY f.language ORDER BY f.language",
        )?;
        let found = find.query_map([prefix], |row| {
            let language: String = row.get(0)?;
            Ok((name_of(&language), row.get::<_, i64>(1)?))
        })?;
        let found: Vec<(&str, usize)> = found
            .map(|row| row.map(|(name, files)| (name, usize::try_from(files).unwrap_or(0))))
            .collect::<Result<_, _>>()?;
        Ok((!found.is_empty()).then_some(Self(found)))
    }

    /// Among these files.
    pub fn among<'a>(
        db: &Connection,
        paths: impl IntoIterator<Item = &'a str>,
    ) -> rusqlite::Result<Option<Self>> {
        let mut found: Vec<(&str, usize)> = Vec::new();
        for path in paths {
            let Some(name) = language_of(db, path)? else { continue };
            match found.iter_mut().find(|(known, _)| *known == name) {
                Some((_, files)) => *files += 1,
                None => found.push((name, 1)),
            }
        }
        Ok((!found.is_empty()).then_some(Self(found)))
    }

    pub fn files(&self) -> usize {
        self.0.iter().map(|(_, files)| files).sum()
    }
}

impl fmt::Display for Unfollowed {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        for (at, (name, files)) in self.0.iter().enumerate() {
            let before = if at == 0 { "" } else { " and " };
            let s = if *files == 1 { "" } else { "s" };
            write!(formatter, "{before}{} {name} file{s}", js::with_commas(*files))?;
        }
        Ok(())
    }
}

/// `Python` for a file of a language at level 1, and nothing for any other. One
/// that isn't in the index, because it was deleted, counts by its ending.
pub fn language_of(db: &Connection, path: &str) -> rusqlite::Result<Option<&'static str>> {
    let language: Option<String> = db
        .prepare_cached("SELECT language FROM files WHERE path = ?")?
        .query_row([path], |row| row.get(0))
        .optional()?;
    if let Some(language) = language {
        let found = LANGUAGES.iter().find(|(name, ..)| *name == language);
        return Ok(found.map(|(_, shown, _)| *shown));
    }
    let ending = path.rsplit_once('.').map_or("", |(_, ending)| ending);
    let by_ending = LANGUAGES
        .iter()
        .find(|(_, _, endings)| endings.iter().any(|one| one.eq_ignore_ascii_case(ending)));
    let Some((name, shown, _)) = by_ending else { return Ok(None) };
    // With the language switched off, such a file is only a text.
    let is_read = db.prepare_cached("SELECT 1 FROM files WHERE language = ?")?.exists([name])?;
    Ok(is_read.then_some(*shown))
}

fn name_of(language: &str) -> &'static str {
    LANGUAGES.iter().find(|(name, ..)| *name == language).map_or("other", |(_, shown, _)| shown)
}
