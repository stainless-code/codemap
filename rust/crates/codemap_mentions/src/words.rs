//! Single words of Python that may mean a name of another file: `apphook="ParentApp"`
//! for a class, `extensions = ["mydocs"]` for a module, `settings.PAGE_SIZE` for a
//! setting. Nobody knows what reads them, so they only count where the word can hardly
//! mean something else.

use std::collections::BTreeMap;

use codemap_project::Config;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::comments::Comments;
use crate::{LineCounter, Problem, read_texts};

/// The first place in another file that has the name in quotes, or behind a dot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WordMention {
    pub path: String,
    /// Nothing if the word is the name of the module.
    pub name: Option<String>,
    pub named_in: String,
    pub line: u32,
    /// Behind a dot.
    pub is_member: bool,
}

/// A file and a name in it, by the word that means them: `ParentApp`, `.PAGE_SIZE`.
type Meanings = FxHashMap<String, Vec<(String, Option<String>)>>;

/// `given` are all files that there are, if Git can't list them.
pub fn find_word_mentions(
    db: &Connection,
    config: &Config,
    given: Option<&[String]>,
) -> Result<Vec<WordMention>, Problem> {
    let mut meanings = Meanings::default();
    add_names(db, &mut meanings)?;
    add_modules(db, &mut meanings)?;
    if meanings.is_empty() {
        return Ok(Vec::new());
    }
    let mut files = db.prepare("SELECT path FROM files WHERE language = 'python'")?;
    let files: FxHashSet<String> =
        files.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?;
    let may_name = |path: &str| files.contains(path) || is_native(path);
    let found = read_texts(config, given, may_name, |text, named_in| {
        let words = words_in(text, named_in, &meanings);
        words.into_iter().map(|word| (word, named_in.to_owned())).collect()
    })?;
    let mut first = BTreeMap::new();
    for (Word { text, line, is_entry }, named_in) in found {
        let is_member = text.starts_with('.');
        for (path, name) in meanings.get(&text).into_iter().flatten() {
            // The name of a package in its own files is a label.
            let is_label = name.is_none()
                && path.strip_suffix("__init__.py").is_some_and(|own| named_in.starts_with(own));
            let is_own = is_entry && *path == named_in;
            if !is_label && !is_own {
                let place = (named_in.clone(), line);
                let known = first.entry((path, name, is_member)).or_insert_with(|| place.clone());
                if place < *known {
                    *known = place;
                }
            }
        }
    }
    let mentions = first.into_iter().map(|((path, name, is_member), (named_in, line))| {
        WordMention { path: path.clone(), name: name.clone(), named_in, line, is_member }
    });
    Ok(mentions.collect())
}

fn add_names(db: &Connection, meanings: &mut Meanings) -> rusqlite::Result<()> {
    let mut names = db.prepare(
        "SELECT DISTINCT e.name, e.file_path FROM files f CROSS JOIN exports e ON e.file_path = f.path
         WHERE f.language = 'python' AND e.is_re_export = 0
           AND (e.kind <> 'internal' OR e.name GLOB '_[^_]*')",
    )?;
    let mut names = names.query([])?;
    while let Some(row) = names.next()? {
        let name = row.get_ref(0)?.as_str()?;
        let mut add = |word: String| -> rusqlite::Result<()> {
            let meaning = (row.get(1)?, Some(name.to_owned()));
            meanings.entry(word).or_default().push(meaning);
            Ok(())
        };
        if is_distinctive(name) {
            add(name.to_owned())?;
        }
        // `settings.PAGE_SIZE`, `tools._clean()`
        if name.len() > 3 && (!name.contains(char::is_lowercase) || name.starts_with('_')) {
            add(format!(".{name}"))?;
        }
    }
    Ok(())
}

/// Modules and packages in no other package that nobody imports: one word is their full
/// name.
fn add_modules(db: &Connection, meanings: &mut Meanings) -> rusqlite::Result<()> {
    let mut files = db.prepare(
        "SELECT path, EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = path)
         FROM files WHERE language = 'python'",
    )?;
    let files: Vec<(String, bool)> =
        files.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
    let folder_of = |path: &str| path.rfind('/').map_or(0, |slash| slash + 1);
    let packages: FxHashSet<&str> =
        files.iter().filter_map(|(path, _)| path.strip_suffix("__init__.py")).collect();
    let mut is_imported_from_outside = db.prepare(
        "SELECT 1 FROM dependencies
         WHERE to_path > ?1 || '/' AND to_path < ?1 || '0'
           AND NOT (from_path > ?1 || '/' AND from_path < ?1 || '0')",
    )?;
    for (path, is_imported) in &files {
        // `main("custom_fixers")` for a package.
        if let Some(package) = path.strip_suffix("/__init__.py") {
            let (around, name) = package.split_at(folder_of(package));
            if !packages.contains(around) && !is_imported_from_outside.exists([package])? {
                meanings.entry(name.to_owned()).or_default().push((path.clone(), None));
            }
        }
        let (folder, file) = path.split_at(folder_of(path));
        if let Some(module) = file.strip_suffix(".py").filter(|_| !is_imported)
            && !packages.contains(folder)
        {
            meanings.entry(module.to_owned()).or_default().push((path.clone(), None));
        }
    }
    Ok(())
}

/// The other half of a Python package can be in Rust or C, and asks for names by a text.
fn is_native(path: &str) -> bool {
    let ending = path.rsplit_once('.').map_or("", |(_, ending)| ending);
    matches!(ending, "rs" | "c" | "cc" | "cpp" | "cxx" | "h" | "hpp" | "pyx" | "pxd" | "pxi")
}

/// `ParentApp`, `page_size` and `_find`, but not `remove`, `Name` or `DEBUG`.
pub(crate) fn is_distinctive(name: &str) -> bool {
    let inner = name.trim_matches('_');
    if name.starts_with('_') && !name.starts_with("__") && inner.len() > 1 {
        return true;
    }
    let has_upper_inside = inner.chars().skip(1).any(char::is_uppercase);
    inner.contains('_') || has_upper_inside && inner.contains(char::is_lowercase)
}

#[derive(Debug, PartialEq, Eq)]
struct Word {
    text: String,
    line: u32,
    /// It only repeats what the file declares: in its `__all__`, or in
    /// `Item = TypeVar("Item")`.
    is_entry: bool,
}

/// The known words, each with its first line. In quotes, a word is the whole text.
fn words_in(text: &str, named_in: &str, meanings: &Meanings) -> Vec<Word> {
    let mut found = Vec::new();
    let mut seen = FxHashSet::default();
    let mut comments = None;
    let mut lines = LineCounter { text, line: 1, start: 0 };
    let bytes = text.as_bytes();
    let mut next = 0;
    while let Some(sign) = text[next..].find(['"', '\'', '.']).map(|found| next + found) {
        next = sign + 1;
        let rest = &bytes[next..];
        let length = rest.iter().take_while(|b| b.is_ascii_alphanumeric() || **b == b'_').count();
        let end = next + length;
        // `"%s.Middleware" % module`, `f"{module}.Middleware"`, `module + ".Middleware"`
        let before = &text[..sign];
        let is_end = bytes[sign] == b'.'
            && (before.ends_with(['}', '"', '\'']) || before.ends_with("%s"))
            && matches!(bytes.get(end), Some(b'"' | b'\''));
        let word = match bytes[sign] {
            b'.' if is_end => &text[next..end],
            b'.' => &text[sign..end],
            quote if bytes.get(end) == Some(&quote) => &text[next..end],
            // `"Shapes.Circle"` for a class with another one in it
            quote if bytes.get(end) == Some(&b'.') && is_name_until(&bytes[end + 1..], quote) => {
                &text[next..end]
            }
            _ => continue,
        };
        next = end;
        if seen.contains(word) || !meanings.contains_key(word) {
            continue;
        }
        let is_entry = !is_end && repeats_declaration(text, sign, word);
        if !comments.get_or_insert_with(|| Comments::new(named_in, text)).has(sign) {
            if !is_entry {
                seen.insert(word);
            }
            found.push(Word { text: word.to_owned(), line: lines.at(sign), is_entry });
        }
    }
    found
}

fn is_name_until(bytes: &[u8], quote: u8) -> bool {
    let length = bytes.iter().take_while(|b| b.is_ascii_alphanumeric() || **b == b'_').count();
    length > 0 && bytes.get(length) == Some(&quote)
}

fn repeats_declaration(text: &str, at: usize, word: &str) -> bool {
    let line = &text[text[..at].rfind('\n').map_or(0, |end| end + 1)..at];
    let is_declared =
        line.strip_prefix(word).is_some_and(|rest| rest.trim_ascii_start().starts_with([':', '=']));
    // No list of names has a bracket inside.
    is_declared
        || text[..at].rfind("__all__").is_some_and(|start| !text[start..at].contains([']', ')']))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_word_that_means_one_thing_counts() {
        let all = ["ParentApp", "page_size", "_find", "remove", "Name", "DEBUG", "_x", "__all__"];
        let kept: Vec<&str> = all.into_iter().filter(|name| is_distinctive(name)).collect();
        assert_eq!(kept, ["ParentApp", "page_size", "_find"]);
    }

    #[test]
    fn a_word_stands_alone_in_quotes_or_behind_a_dot() {
        let meaning = |word: &str| (word.to_owned(), Vec::new());
        let meanings = ["page_size", "ParentApp", ".SIZE", "Reverse", "Outer"]
            .into_iter()
            .map(meaning)
            .collect();
        let text = "a = 'the page_size'\n# 'ParentApp'\nb = x['page_size']\nc = \"ParentApp\"\nd = 'ParentApp'\ne = conf.SIZE + conf.SIZES + SIZE\nf = '%s.Reverse' % m\ng = f\"{m}.Outer\"\n";
        let found = words_in(text, "a.py", &meanings);
        let word = |word: &str, line| Word { text: word.to_owned(), line, is_entry: false };
        let expected = [
            word("page_size", 3),
            word("ParentApp", 4),
            word(".SIZE", 6),
            word("Reverse", 7),
            word("Outer", 8),
        ];
        assert_eq!(found, expected);
    }
}
