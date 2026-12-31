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

/// The same for the files of any language that isn't JavaScript. `rename` and
/// `apply` don't edit them, and no `package.json` speaks of their imports.
pub const OTHER_LANGUAGES: &str = "(SELECT path FROM other_language_files)";

/// A language that isn't JavaScript.
struct Language {
    /// `files.language`
    name: &'static str,
    /// As people write it.
    shown: &'static str,
    endings: &'static [&'static str],
    /// Whether the index knows where its imports lead and what its names mean.
    is_followed: bool,
    /// Whether `move` knows what has to change in the other files when one of them moves.
    is_moved: bool,
}

const LANGUAGES: [Language; 4] = [
    Language { name: "go", shown: "Go", endings: &["go"], is_followed: true, is_moved: false },
    Language {
        name: "java",
        shown: "Java",
        endings: &["java"],
        is_followed: false,
        is_moved: false,
    },
    Language {
        name: "python",
        shown: "Python",
        endings: &["py", "pyi"],
        is_followed: true,
        is_moved: true,
    },
    Language { name: "rust", shown: "Rust", endings: &["rs"], is_followed: false, is_moved: false },
];

/// How many files there are of each language: `2,943 Python files`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileCounts(Vec<(&'static str, usize)>);

impl FileCounts {
    /// Those that nobody follows, and whose path starts with `prefix`. Nothing
    /// without one.
    pub fn unfollowed_below(db: &Connection, prefix: &str) -> rusqlite::Result<Option<Self>> {
        Self::below(db, PATHS, prefix)
    }

    /// The same for all files that aren't scripts.
    pub fn others_below(db: &Connection, prefix: &str) -> rusqlite::Result<Option<Self>> {
        Self::below(db, OTHER_LANGUAGES, prefix)
    }

    /// Those of one language.
    pub fn of_language_below(
        db: &Connection,
        language: &str,
        prefix: &str,
    ) -> rusqlite::Result<Option<Self>> {
        let found = Self::others_below(db, prefix)?;
        let shown = name_of(language);
        let found = found.and_then(|all| all.0.into_iter().find(|(name, _)| *name == shown));
        Ok(found.map(|one| Self(vec![one])))
    }

    fn below(db: &Connection, paths: &str, prefix: &str) -> rusqlite::Result<Option<Self>> {
        let mut find = db.prepare_cached(&format!(
            "SELECT f.language, count(*)
             FROM {paths} s CROSS JOIN files f ON f.path = s.path
             WHERE substr(f.path, 1, length(?1)) = ?1
             GROUP BY f.language ORDER BY f.language"
        ))?;
        let found = find.query_map([prefix], |row| {
            let language: String = row.get(0)?;
            Ok((name_of(&language), row.get::<_, i64>(1)?))
        })?;
        let found: Vec<(&str, usize)> = found
            .map(|row| row.map(|(name, files)| (name, usize::try_from(files).unwrap_or(0))))
            .collect::<Result<_, _>>()?;
        Ok((!found.is_empty()).then_some(Self(found)))
    }

    /// Those among these files that nobody follows.
    pub fn unfollowed_among<'a>(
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

impl fmt::Display for FileCounts {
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
    let language = find_language(db, path)?.filter(|language| !language.is_followed);
    Ok(language.map(|language| language.shown))
}

/// `Python` for any file that isn't JavaScript, followed or not.
pub fn other_language(db: &Connection, path: &str) -> rusqlite::Result<Option<&'static str>> {
    Ok(find_language(db, path)?.map(|language| language.shown))
}

/// `Go` for a file that `move` can't give a new place, because nobody would correct the
/// others.
pub fn unmoved_language(db: &Connection, path: &str) -> rusqlite::Result<Option<&'static str>> {
    let language = find_language(db, path)?.filter(|language| !language.is_moved);
    Ok(language.map(|language| language.shown))
}

/// Whether the index knows who imports a file that isn't JavaScript.
pub fn is_followed(db: &Connection, path: &str) -> rusqlite::Result<bool> {
    Ok(find_language(db, path)?.is_some_and(|language| language.is_followed))
}

/// `TypeScript and JavaScript`, and the other languages of the project whose
/// imports lead somewhere.
pub fn followed_languages(db: &Connection) -> rusqlite::Result<String> {
    let mut names = vec!["TypeScript", "JavaScript"];
    for language in LANGUAGES.iter().filter(|language| language.is_followed) {
        if is_read(db, language)? {
            names.push(language.shown);
        }
    }
    let last = names.pop().unwrap_or_default();
    Ok(format!("{} and {last}", names.join(", ")))
}

fn is_read(db: &Connection, language: &Language) -> rusqlite::Result<bool> {
    db.prepare_cached("SELECT 1 FROM files WHERE language = ?")?.exists([language.name])
}

fn find_language(db: &Connection, path: &str) -> rusqlite::Result<Option<&'static Language>> {
    let language: Option<String> = db
        .prepare_cached("SELECT language FROM files WHERE path = ?")?
        .query_row([path], |row| row.get(0))
        .optional()?;
    if let Some(language) = language {
        return Ok(LANGUAGES.iter().find(|one| one.name == language));
    }
    let ending = path.rsplit_once('.').map_or("", |(_, ending)| ending);
    let by_ending = LANGUAGES
        .iter()
        .find(|language| language.endings.iter().any(|one| one.eq_ignore_ascii_case(ending)));
    let Some(language) = by_ending else { return Ok(None) };
    // With the language switched off, such a file is only a text.
    Ok(is_read(db, language)?.then_some(language))
}

fn name_of(language: &str) -> &'static str {
    LANGUAGES.iter().find(|one| one.name == language).map_or("other", |one| one.shown)
}
