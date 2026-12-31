//! Things of Python that a text names: `"app.auth.Backend"` in the settings of
//! Django, `app.main:run` in a `pyproject.toml` or a command. Where such a name
//! leads is what an import of it would find.

use std::sync::LazyLock;

use codemap_modules::{PythonModules, Target};
use codemap_project::Config;
use codemap_text::has_python_ending;
use regex::Regex;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::comments::Comments;
use crate::{LineCounter, Problem, read_texts};

/// One place that names a module of Python, or something in it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct NameMention {
    /// The file of the module.
    pub path: String,
    /// Nothing if only the module is named, and `*` for everything in it.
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

/// `from model import Fare`
static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bfrom[ \t]+([A-Za-z_][A-Za-z0-9_.]*)[ \t]+import\b").expect("a valid pattern")
});

/// Reads all files of the project, as [`crate::find_mentions`] does.
pub fn find_name_mentions(
    db: &Connection,
    config: &Config,
    modules: &PythonModules,
    given: Option<&[String]>,
) -> Result<Vec<NameMention>, Problem> {
    let own = OwnModules::read(db)?;
    if own.beginnings.is_empty() {
        return Ok(Vec::new());
    }
    let mut found = read_texts(
        config,
        given,
        |_| true,
        |text, named_in| mentions_in(text, named_in, &own, modules),
    )?;
    found.sort_unstable();
    found.dedup();
    Ok(found)
}

/// The modules of the project, by what a text may call them.
#[derive(Default)]
struct OwnModules {
    /// What a full name can begin with: a folder or a module.
    beginnings: FxHashSet<String>,
    /// By the last two parts of their names, `checkout.forms`.
    by_end: FxHashMap<String, Vec<String>>,
    /// By the last part, `forms`.
    by_name: FxHashMap<String, Vec<String>>,
    paths: FxHashSet<String>,
}

impl OwnModules {
    fn read(db: &Connection) -> rusqlite::Result<Self> {
        let mut statement = db.prepare("SELECT path FROM files WHERE language = 'python'")?;
        let mut rows = statement.query([])?;
        let mut own = Self::default();
        while let Some(row) = rows.next()? {
            own.add(row.get_ref(0)?.as_str()?);
        }
        Ok(own)
    }

    fn add(&mut self, path: &str) {
        for part in path.split('/') {
            let part = part.split('.').next().unwrap_or(part);
            if !self.beginnings.contains(part) {
                self.beginnings.insert(part.to_owned());
            }
        }
        self.paths.insert(path.to_owned());
        let name = module_of(path).rsplit('/').next().unwrap_or(path);
        self.by_name.entry(name.to_owned()).or_default().push(path.to_owned());
        let mut parts = module_of(path).rsplit('/');
        if let (Some(last), Some(before)) = (parts.next(), parts.next()) {
            self.by_end.entry(format!("{before}.{last}")).or_default().push(path.to_owned());
        }
    }

    /// `checkout.forms` for `shop/apps/checkout/forms.py`: code can put the rest in
    /// front of it.
    fn ending_with(&self, name: &str) -> impl Iterator<Item = &String> {
        let last_two = name.rmatch_indices('.').nth(1).map_or(name, |(dot, _)| &name[dot + 1..]);
        let end = format!("/{}", name.replace('.', "/"));
        let found = self.by_end.get(last_two).into_iter().flatten();
        found.filter(move |path| format!("/{}", module_of(path)).ends_with(&end))
    }
}

/// `app/web` for `app/web.py` and `app/web/__init__.py`
fn module_of(path: &str) -> &str {
    let stem = path.rsplit_once('.').map_or(path, |(stem, _)| stem);
    stem.strip_suffix("/__init__").unwrap_or(stem)
}

/// `"Form"` and `"Other"` in `get_classes("app.forms", ["Form", "Other"])`: texts with
/// one word, behind a text and in the same brackets.
fn words_behind(text: &str) -> Vec<&str> {
    const FAR_ENOUGH: usize = 4000;
    let mut words = Vec::new();
    let mut open = 0_u32;
    let mut rest = text;
    while let Some(at) = rest.find(['(', '[', '{', ')', ']', '}', '"', '\'', ':']) {
        let sign = rest.as_bytes()[at];
        rest = &rest[at + 1..];
        match sign {
            b'(' | b'[' | b'{' => open += 1,
            // The next entry of a dict, or the end.
            b':' | b')' | b']' | b'}' if open == 0 => break,
            b':' => {}
            b')' | b']' | b'}' => open -= 1,
            quote => {
                let Some(end) = rest.find(quote as char) else { break };
                let word = &rest[..end];
                let is_name = word.starts_with(|c: char| c.is_alphabetic() || c == '_')
                    && word.chars().all(|c| c.is_alphanumeric() || c == '_');
                if is_name {
                    words.push(word);
                }
                rest = &rest[end + 1..];
            }
        }
        if text.len() - rest.len() > FAR_ENOUGH {
            break;
        }
    }
    words
}

fn mentions_in(
    text: &str,
    named_in: &str,
    own: &OwnModules,
    modules: &PythonModules,
) -> Vec<NameMention> {
    let is_python = has_python_ending(named_in);
    let ending = named_in.rsplit_once('.').map_or("", |(_, ending)| ending);
    let mut mentions = benchmarks_in(text, named_in, own);
    if matches!(ending, "ipynb" | "qmd") {
        // One with a dot is found below.
        let is_plain = |found: &str, _: usize| !found.contains('.');
        mentions.extend(imports_in(text, named_in, own, modules, is_plain));
    } else if is_python {
        let mut texts = CodeTexts { text, next: 0, open: None };
        mentions.extend(imports_in(text, named_in, own, modules, |_, at| texts.has(at)));
    }
    let lines = LineCounter { text, line: 1, start: 0 };
    let mut names = NamesIn { text, named_in, own, is_python, comments: None, lines, mentions };
    for found in NAME.find_iter(text) {
        let first = found.as_str().split(['.', ':']).next().unwrap_or_default();
        if !own.beginnings.contains(first) {
            continue;
        }
        if let Some(path) = script_of(text, found.range(), named_in, own) {
            names.add(found.start(), [(&*path, Some("*"))]);
            continue;
        }
        let before = &text[..found.start()];
        let is_relative = if is_python {
            // `import_module(package + ".core.tools")`
            let quote = before.strip_suffix('.').and_then(|before| before.chars().next_back());
            matches!(quote, Some('"' | '\'')) && text[found.end()..].chars().next() == quote
        } else {
            // `handler=".events.clean"` in the ZCML of Zope
            ending == "zcml" && before.ends_with("\".")
        };
        if !is_relative && !stands_alone(text, found.range(), is_python) {
            continue;
        }
        if is_python && !found.as_str().contains(':') {
            let words = words_behind(&text[found.end() + 1..]);
            if !words.is_empty() {
                let paths = own.ending_with(found.as_str());
                let meant = paths.flat_map(|path| words.iter().map(|word| (&**path, Some(*word))));
                names.add(found.start(), meant);
            }
        }
        let written = &text[found.start() - usize::from(is_relative)..found.end()];
        let Some((path, name)) = meant_by(written, named_in, modules) else {
            names.add_by_a_part(found, is_relative);
            continue;
        };
        // `"tests.test_auth.Backend"` in `tests/test_auth.py`: something looks it up.
        if path == named_in && (name.is_none() || !is_python || names.place(found.start()).1) {
            continue;
        }
        let imported = if is_python { Vec::new() } else { imported_names(&text[found.end()..]) };
        if imported.is_empty() {
            names.add(found.start(), [(&*path, name.as_deref())]);
        } else {
            names.add(found.start(), imported.into_iter().map(|name| (&*path, Some(name))));
        }
    }
    names.mentions
}

/// What the names in one text mean. They have to come in their order.
struct NamesIn<'a> {
    text: &'a str,
    named_in: &'a str,
    own: &'a OwnModules,
    is_python: bool,
    comments: Option<Comments<'a>>,
    lines: LineCounter<'a>,
    mentions: Vec<NameMention>,
}

impl<'a> NamesIn<'a> {
    /// The line, and whether it's in a comment or in documentation.
    fn place(&mut self, at: usize) -> (u32, bool) {
        let comments = self.comments.get_or_insert_with(|| Comments::new(self.named_in, self.text));
        (self.lines.at(at), comments.has(at))
    }

    fn add<'m>(&mut self, at: usize, meant: impl IntoIterator<Item = (&'m str, Option<&'m str>)>) {
        let mut meant = meant.into_iter().peekable();
        if meant.peek().is_none() {
            return;
        }
        let (line, is_note) = self.place(at);
        self.mentions.extend(meant.map(|(path, name)| NameMention {
            path: path.to_owned(),
            name: name.map(str::to_owned),
            named_in: self.named_in.to_owned(),
            line,
            is_note,
        }));
    }

    /// An import of the name would lead nowhere, but whoever reads it can know the folder.
    fn add_by_a_part(&mut self, found: regex::Match<'a>, is_relative: bool) {
        let (own, named_in, is_python) = (self.own, self.named_in, self.is_python);
        let (at, written) = (found.start(), found.as_str());
        // `load("core.tools")`
        let is_given = || self.text[..at - 1].trim_ascii_end().ends_with('(');
        if is_python && !written.contains(':') && (is_relative || is_given()) {
            let others = own.ending_with(written).filter(|path| *path != named_in);
            self.add(at, others.map(|path| (&**path, None)));
        }
        // `class: helpers.Upper` in a config, or `"helpers.Upper"` in the code beside it.
        let folder = &named_in[..named_in.rfind('/').map_or(0, |slash| slash + 1)];
        if let Some((module, name)) = written.split_once('.')
            && (is_python || is_config(named_in))
            && !name.contains(['.', ':'])
            && name != "py"
            && let Some(paths) = own.by_name.get(module)
        {
            let is_near =
                |path: &&String| path.strip_prefix(folder).is_some_and(|rest| !rest.contains('/'));
            let paths = paths.iter().filter(|path| !is_python || is_near(path));
            self.add(at, paths.map(|path| (&**path, Some(name))));
        }
    }
}

/// Places in texts of Python that hold code, for `python -c` or a new file. They have to be
/// asked for from the first to the last.
struct CodeTexts<'a> {
    text: &'a str,
    /// How far it has looked for long texts.
    next: usize,
    /// The quotes of the long text there, and whether it can be code.
    open: Option<(&'a str, bool)>,
}

impl CodeTexts<'_> {
    fn has(&mut self, at: usize) -> bool {
        while let Some(found) = self.text[self.next..at].find(['"', '\'']) {
            let start = self.next + found;
            let quotes = self.text.get(start..start + 3);
            let Some(quotes) = quotes.filter(|it| matches!(*it, "\"\"\"" | "'''")) else {
                self.next = start + 1;
                continue;
            };
            self.next = start + 3;
            match self.open {
                Some((open, _)) if open == quotes => self.open = None,
                Some(_) => {}
                None => {
                    // `code = f"""`, but no docstring
                    let before =
                        self.text[..start].trim_end_matches(|c: char| c.is_ascii_alphabetic());
                    let before = before.trim_ascii_end();
                    self.open = Some((quotes, before.ends_with(['=', '(', ',', '[', '+'])));
                }
            }
            if self.next >= at {
                break;
            }
        }
        if let Some((_, is_code)) = self.open {
            return is_code;
        }
        let line = &self.text[..at];
        let line = &line[line.rfind('\n').map_or(0, |end| end + 1)..];
        line.contains(['"', '\'']) && !line.contains('#')
    }
}

/// What each `from … import …` brings that `counts`.
fn imports_in(
    text: &str,
    named_in: &str,
    own: &OwnModules,
    modules: &PythonModules,
    mut counts: impl FnMut(&str, usize) -> bool,
) -> Vec<NameMention> {
    let mut mentions = Vec::new();
    let mut lines = LineCounter { text, line: 1, start: 0 };
    for found in IMPORT.captures_iter(text) {
        let is_own = |module: &regex::Match| {
            let first = module.as_str().split('.').next().unwrap_or_default();
            own.beginnings.contains(first)
        };
        let Some(module) = found.get(1).filter(is_own) else { continue };
        if !counts(module.as_str(), module.start()) {
            continue;
        }
        let Some((path, None)) = meant_by(module.as_str(), named_in, modules) else { continue };
        let line = lines.at(module.start());
        mentions.extend(imported_names(&text[module.end()..]).into_iter().map(|name| {
            NameMention {
                path: path.clone(),
                name: Some(name.to_owned()),
                named_in: named_in.to_owned(),
                line,
                is_note: false,
            }
        }));
    }
    mentions
}

fn is_config(path: &str) -> bool {
    let ending = path.rsplit_once('.').map_or("", |(_, ending)| ending);
    matches!(ending, "yaml" | "yml" | "toml" | "json" | "ini" | "cfg" | "conf")
}

/// All files in the `benchmark_dir` of `asv`, which looks for names in them.
/// <https://asv.readthedocs.io/en/stable/asv.conf.json.html>
fn benchmarks_in(text: &str, named_in: &str, own: &OwnModules) -> Vec<NameMention> {
    static FOLDER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?m)^\s*"benchmark_dir"\s*:\s*"(?:\./)?([^"]*?)/?""#)
            .expect("a valid pattern")
    });
    let (around, name) = named_in.split_at(named_in.rfind('/').map_or(0, |slash| slash + 1));
    if !matches!(name, "asv.conf.json" | "asv.conf.jsonc") {
        return Vec::new();
    }
    let found = FOLDER.captures(text).and_then(|found| found.get(1));
    let folder = format!("{around}{}/", found.map_or("benchmarks", |folder| folder.as_str()));
    let at = found.map_or(0, |folder| folder.start());
    let line = LineCounter { text, line: 1, start: 0 }.at(at);
    let mut paths: Vec<&String> =
        own.paths.iter().filter(|path| path.starts_with(&folder)).collect();
    paths.sort_unstable();
    let mention = |path: &String| NameMention {
        path: path.clone(),
        name: Some("*".to_owned()),
        named_in: named_in.to_owned(),
        line,
        is_note: false,
    };
    paths.into_iter().map(mention).collect()
}

/// `build.py` in the `script = "build.py"` of a `pyproject.toml`. Before a `=`, it says
/// how a tool treats the file.
fn script_of(
    text: &str,
    found: std::ops::Range<usize>,
    named_in: &str,
    own: &OwnModules,
) -> Option<String> {
    let folder = named_in.strip_suffix("pyproject.toml")?;
    if !has_python_ending(&text[found.clone()]) {
        return None;
    }
    let start = text[..found.start].rfind(['"', '\''])? + 1;
    let quote = text.as_bytes()[start - 1];
    if text.as_bytes().get(found.end) != Some(&quote)
        || text[found.end + 1..].trim_start_matches([' ', '\t']).starts_with('=')
    {
        return None;
    }
    let path = text[start..found.end].trim_start_matches("./");
    own.paths.get(&format!("{folder}{path}")).cloned()
}

/// In Python only a string that is nothing but the name counts, because
/// everything else is code. What `import_module(name, package="app.plugins")` loads is
/// in `dynamic_imports`.
fn stands_alone(text: &str, found: std::ops::Range<usize>, is_python: bool) -> bool {
    let before = text[..found.start].chars().next_back();
    let mut rest = &text[found.end..];
    if is_python && text[found.clone()].contains(':') {
        // `"app.main:Shop.server"`
        rest = rest.trim_start_matches(|c: char| c.is_alphanumeric() || matches!(c, '_' | '.'));
    }
    let after = rest.chars().next();
    let is_quote = |one: Option<char>| matches!(one, Some('"' | '\''));
    if is_python {
        let is_package = |before: &str| before.trim_end_matches(['"', '\'']).ends_with("package=");
        return is_quote(before) && before == after && !is_package(&text[..found.start]);
    }
    let goes_on =
        |one: Option<char>| one.is_some_and(|c| c.is_alphanumeric() || "_./\\-@".contains(c));
    // Documentation writes `app.auth.login()`.
    let is_call = after == Some('(') && !text[found.end..].starts_with("()");
    let ends = !is_call && {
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
    let end = if names.starts_with('(') {
        names.find(')')
    } else {
        names.find(['\n', '"', '\'', '\\', ';'])
    };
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
        let mut own = OwnModules::default();
        for path in ["app/auth.py", "app/web/__init__.py", "main.py", "shop/web/forms.py"] {
            own.add(path);
        }
        let named = |text: &str, named_in: &str| {
            let found = mentions_in(text, named_in, &own, &modules);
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
            ("X = 'main.run'", "main.py#run"),
            // Whoever gets both may look for the one in the other.
            ("a = get('app.auth', 'Backend')", "app/auth.py#Backend app/auth.py#"),
            ("a = {'app.auth': ('A', ['B', 'c d']), 'x': 'C'}, 'D'", "app/auth.py#"),
            (
                "a = get('app.auth', ('A', ['B', 'c d'])), 'D'",
                "app/auth.py#A app/auth.py#B app/auth.py#",
            ),
            ("a = {'app.auth': 'A'}", "app/auth.py#"),
            ("a = load('web.forms')", "shop/web/forms.py#"),
            ("a = load(name, 'web.forms')", ""),
            ("a = __import__(root + '.web.forms')", "shop/web/forms.py#"),
            ("run('-c', 'from app.auth import a, b; a()')", "app/auth.py#a app/auth.py#b"),
            ("# 'from app.auth import a'", ""),
            ("from app.auth import a", ""),
            (
                "X = 1\nCODE = f\"\"\"\nfrom app.auth import a\n\"\"\"\nfrom app.auth import b",
                "app/auth.py#a",
            ),
            ("def go():\n    \"\"\"\n    from app.auth import a\n    \"\"\"", ""),
        ] {
            assert_eq!(named(text, "settings.py"), expected, "{text}");
        }
        for (text, expected) in [
            ("run = \"app.auth:login\"", "app/auth.py#login"),
            ("CMD gunicorn main:app --reload", "main.py#app"),
            ("https://app.auth.com/x", ""),
            ("python -m app.web.", "app/web/__init__.py#"),
            ("see main.py", ""),
            ("* `app.auth.login()` is new", "app/auth.py#login"),
            ("app.auth.login(1)", ""),
            ("from app.auth cimport (\n a as b,\n c)", "app/auth.py#a app/auth.py#c"),
            ("from app.auth import a, c\nd", "app/auth.py#a app/auth.py#c"),
            ("from app.auth importing", "app/auth.py#"),
        ] {
            assert_eq!(named(text, "pyproject.toml"), expected, "{text}");
        }
    }
}
