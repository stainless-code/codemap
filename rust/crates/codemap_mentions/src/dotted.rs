//! Things of Python that a text names: `"app.auth.Backend"` in the settings of
//! Django, `app.main:run` in a `pyproject.toml` or a command. Where such a name
//! leads is what an import of it would find.

use std::sync::LazyLock;

use codemap_modules::{PythonModules, Target};
use codemap_project::Config;
use codemap_text::has_python_ending;
use regex::Regex;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::comments::Comments;
use crate::{LineCounter, Problem, read_texts};

/// One place that names a module of Python, or something in it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct NameMention {
    /// The file of the module.
    pub path: String,
    /// Nothing if only the module is named.
    pub name: Option<String>,
    pub named_in: String,
    pub line: u32,
    /// In a comment or in documentation, which loads nothing.
    pub is_note: bool,
}

static NAME: LazyLock<Regex> = LazyLock::new(|| {
    let name = r"[A-Za-z_][A-Za-z0-9_]*";
    Regex::new(&format!(r"{name}(?:\.{name})+(?::{name})?|{name}:{name}")).expect("a valid pattern")
});

/// Reads all files of the project, as [`crate::find_mentions`] does.
pub fn find_name_mentions(
    db: &Connection,
    config: &Config,
    modules: &PythonModules,
    given: Option<&[String]>,
) -> Result<Vec<NameMention>, Problem> {
    let beginnings = beginnings(db)?;
    if beginnings.is_empty() {
        return Ok(Vec::new());
    }
    let mut found = read_texts(config, given, |text, named_in| {
        mentions_in(text, named_in, &beginnings, modules)
    })?;
    found.sort_unstable();
    found.dedup();
    Ok(found)
}

/// What a full name of the project can begin with: a folder or a module.
fn beginnings(db: &Connection) -> rusqlite::Result<FxHashSet<String>> {
    let mut statement = db.prepare("SELECT path FROM files WHERE language = 'python'")?;
    let mut rows = statement.query([])?;
    let mut names = FxHashSet::default();
    while let Some(row) = rows.next()? {
        let path = row.get_ref(0)?.as_str()?;
        for part in path.split('/') {
            let part = part.split('.').next().unwrap_or(part);
            if !names.contains(part) {
                names.insert(part.to_owned());
            }
        }
    }
    Ok(names)
}

fn mentions_in(
    text: &str,
    named_in: &str,
    beginnings: &FxHashSet<String>,
    modules: &PythonModules,
) -> Vec<NameMention> {
    let is_python = has_python_ending(named_in);
    let mut mentions = Vec::new();
    let mut comments = None;
    let mut lines = LineCounter { text, line: 1, start: 0 };
    for found in NAME.find_iter(text) {
        let first = found.as_str().split(['.', ':']).next().unwrap_or_default();
        if !beginnings.contains(first) || !stands_alone(text, found.range(), is_python) {
            continue;
        }
        let Some((path, name)) = meant_by(found.as_str(), named_in, modules) else { continue };
        if path == named_in {
            continue;
        }
        let comments = comments.get_or_insert_with(|| Comments::new(named_in, text));
        let (line, is_note) = (lines.at(found.start()), comments.has(found.start()));
        let mut add = |name| {
            let (path, named_in) = (path.clone(), named_in.to_owned());
            mentions.push(NameMention { path, name, named_in, line, is_note });
        };
        let imported = if is_python { Vec::new() } else { imported_names(&text[found.end()..]) };
        if imported.is_empty() {
            add(name);
        }
        for name in imported {
            add(Some(name.to_owned()));
        }
    }
    mentions
}

/// In Python only a string that is nothing but the name counts, because
/// everything else is code.
fn stands_alone(text: &str, found: std::ops::Range<usize>, is_python: bool) -> bool {
    let before = text[..found.start].chars().next_back();
    let after = text[found.end..].chars().next();
    let is_quote = |one: Option<char>| matches!(one, Some('"' | '\''));
    if is_python {
        return is_quote(before) && before == after;
    }
    let goes_on =
        |one: Option<char>| one.is_some_and(|c| c.is_alphanumeric() || "_./\\-@".contains(c));
    let ends = after.is_none_or(|c| c != '(') && {
        // The end of a sentence.
        let is_full_stop = after == Some('.')
            && !text[found.end + 1..].starts_with(|c: char| c.is_alphanumeric() || c == '_');
        is_full_stop || !goes_on(after)
    };
    !goes_on(before) && ends
}

/// `a` and `b` behind `from app.tools` in a file of Cython or a notebook.
fn imported_names(behind: &str) -> Vec<&str> {
    let line = behind.trim_start_matches([' ', '\t']);
    let Some(names) = line.strip_prefix("import").or_else(|| line.strip_prefix("cimport")) else {
        return Vec::new();
    };
    if !names.starts_with([' ', '\t', '(']) || line.len() == behind.len() {
        return Vec::new();
    }
    let names = names.trim_ascii_start();
    let end = if names.starts_with('(') { names.find(')') } else { names.find(['\n', '"', '\\']) };
    let names = names[..end.unwrap_or(names.len())].trim_start_matches('(');
    let first_word = |one: &'_ str| one.split_ascii_whitespace().next().map(str::len);
    names
        .split(',')
        .map(str::trim_ascii)
        .filter_map(|one| Some(&one[..first_word(one)?]))
        .filter(|name| name.chars().all(|c| c.is_alphanumeric() || c == '_'))
        .collect()
}

/// The longest beginning that is a module, and what stands behind it.
fn meant_by(
    written: &str,
    named_in: &str,
    modules: &PythonModules,
) -> Option<(String, Option<String>)> {
    let (module, name) = match written.split_once(':') {
        Some((module, name)) => (module, Some(name)),
        None => (written, None),
    };
    let find = |module: &str| match modules.find(named_in, module) {
        Target::File(path) => Some(path),
        _ => None,
    };
    if let Some(path) = find(module) {
        return Some((path, name.map(ToOwned::to_owned)));
    }
    if name.is_some() {
        return None;
    }
    let mut end = module.len();
    while let Some(dot) = module[..end].rfind('.') {
        if let Some(path) = find(&module[..dot]) {
            let name = module[dot + 1..].split('.').next().unwrap_or_default();
            // `app/main.py` is a path.
            return (name != "py").then(|| (path, Some(name.to_owned())));
        }
        end = dot;
    }
    None
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn a_name_counts_where_an_import_of_it_would_lead() {
        let folder = tempfile::tempdir().unwrap();
        fs::create_dir_all(folder.path().join("app/web")).unwrap();
        for file in ["app/__init__.py", "app/auth.py", "app/web/__init__.py", "main.py"] {
            fs::write(folder.path().join(file), "").unwrap();
        }
        let modules = PythonModules::new(folder.path(), &[]);
        let beginnings = ["app", "main"].map(ToOwned::to_owned).into_iter().collect();
        let named = |text: &str, named_in: &str| {
            let found = mentions_in(text, named_in, &beginnings, &modules);
            let shown = found.into_iter().map(|one| {
                let note = if one.is_note { " (note)" } else { "" };
                format!("{}#{}{note}", one.path, one.name.unwrap_or_default())
            });
            shown.collect::<Vec<_>>().join(" ")
        };
        for (text, expected) in [
            ("X = ['app.auth.Backend', \"app.web\"]", "app/auth.py#Backend app/web/__init__.py#"),
            ("X = 'app.auth.Backend.get'", "app/auth.py#Backend"),
            ("app.auth.Backend()", ""),
            ("X = 'see app.auth.Backend'", ""),
            ("X = 'app.missing.Backend'", "app/__init__.py#missing"),
            ("X = 'other.auth.Backend'", ""),
            ("# 'app.auth.Backend'", "app/auth.py#Backend (note)"),
        ] {
            assert_eq!(named(text, "settings.py"), expected, "{text}");
        }
        for (text, expected) in [
            ("run = \"app.auth:login\"", "app/auth.py#login"),
            ("CMD gunicorn main:app --reload", "main.py#app"),
            ("https://app.auth.com/x", ""),
            ("python -m app.web.", "app/web/__init__.py#"),
            ("see main.py", ""),
            ("from app.auth cimport (\n a as b,\n c)", "app/auth.py#a app/auth.py#c"),
            ("from app.auth import a, c\nd", "app/auth.py#a app/auth.py#c"),
            ("from app.auth importing", "app/auth.py#"),
        ] {
            assert_eq!(named(text, "pyproject.toml"), expected, "{text}");
        }
    }
}
