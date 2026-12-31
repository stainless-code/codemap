//! The code of a symbol, also when its file has changed since the last run.

use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use codemap_db::rows::{Read, Rows, Table};
use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_project::{Languages, paths};
use rustc_hash::FxHashMap;

use crate::languages::{SourceFile, language_of};
use crate::pool::{Finished, Pool, Work};
use crate::projects::Projects;
use crate::read::first_line;

/// A symbol as the index knows it.
#[derive(Clone, Copy, Debug)]
pub struct Indexed<'a> {
    pub file: &'a str,
    pub name: &'a str,
    pub kind: &'a str,
    /// What it is a member of.
    pub parent: Option<&'a str>,
    pub place: Place,
}

/// Lines count from 1.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Place {
    pub line_start: u32,
    pub line_end: u32,
    pub name_line: u32,
    pub name_column_start: u32,
    pub name_column_end: u32,
}

/// The code of a symbol, as its file has it now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolCode {
    pub text: Option<String>,
    /// Where the text is. Without one, where the symbol was.
    pub place: Place,
    /// The file changed since the last run.
    pub is_stale: bool,
    pub is_missing: bool,
    /// Why a file that is there gives no text.
    pub note: Option<String>,
}

/// Reads each file once.
///
/// In a file that has changed, the old lines can belong to something else. So it
/// looks for the symbol again, and only one that is sure to be the same counts.
#[derive(Debug)]
pub struct SymbolReader<'a> {
    db: &'a Connection,
    root: PathBuf,
    files: FxHashMap<String, Option<Rc<Current>>>,
}

#[derive(Debug)]
struct Current {
    text: String,
    /// Only for a file that has changed.
    symbols: Option<Symbols>,
}

#[derive(Debug, Default)]
struct Symbols {
    found: Vec<Symbol>,
    /// Why these may not be all.
    failure: Option<String>,
}

#[derive(Debug)]
struct Symbol {
    name: String,
    kind: String,
    parent: Option<String>,
    place: Place,
}

impl<'a> SymbolReader<'a> {
    pub fn new(db: &'a Connection, root: &Path) -> Self {
        Self { db, root: paths::canonical(root), files: FxHashMap::default() }
    }

    pub fn read(&mut self, wanted: &Indexed) -> rusqlite::Result<SymbolCode> {
        let known = SymbolCode {
            text: None,
            place: wanted.place,
            is_stale: true,
            is_missing: false,
            note: None,
        };
        let Some(file) = self.file(wanted.file)? else {
            return Ok(SymbolCode { is_missing: true, ..known });
        };
        let text = |place| Some(file.lines(place));
        Ok(match file.symbols.as_ref().map(|symbols| symbols.find(wanted)) {
            None => SymbolCode { text: text(wanted.place), is_stale: false, ..known },
            Some(Ok(place)) => SymbolCode { text: text(place), place, ..known },
            Some(Err(why)) => SymbolCode { note: Some(why), ..known },
        })
    }

    fn file(&mut self, path: &str) -> rusqlite::Result<Option<Rc<Current>>> {
        if let Some(file) = self.files.get(path) {
            return Ok(file.clone());
        }
        let file = match self.text(path) {
            Some(text) => {
                let symbols = self.has_changed(path, &text)?.then(|| Symbols::of(path, &text));
                Some(Rc::new(Current { text, symbols }))
            }
            None => None,
        };
        self.files.insert(path.to_owned(), file.clone());
        Ok(file)
    }

    /// A link may lead to another file of the project, but not out of it.
    fn text(&self, path: &str) -> Option<String> {
        let place = paths::canonical(&self.root.join(path));
        let is_inside = place.starts_with(&self.root) && place.is_file();
        let bytes = is_inside.then(|| fs::read(place).ok()).flatten()?;
        Some(codemap_text::text_of(bytes))
    }

    fn has_changed(&self, path: &str, text: &str) -> rusqlite::Result<bool> {
        let mut select = self.db.prepare_cached("SELECT content_hash FROM files WHERE path = ?")?;
        let indexed: Option<String> = select.query_row([path], |row| row.get(0)).optional()?;
        Ok(indexed.is_some_and(|indexed| indexed != codemap_text::hash(text)))
    }
}

impl Current {
    fn lines(&self, Place { line_start, line_end, .. }: Place) -> String {
        let before = line_start.saturating_sub(1) as usize;
        let lines = self.text.split('\n').take(line_end as usize).skip(before);
        lines.collect::<Vec<_>>().join("\n")
    }
}

impl Symbols {
    fn of(path: &str, text: &str) -> Self {
        let file = Arc::new(File { path: path.to_owned(), text: text.to_owned() });
        let failure = match Pool::start(file, 1, 1).and_then(|mut pool| pool.next()) {
            Ok(Some(Finished::Read(symbols))) => return symbols,
            Ok(Some(Finished::TimedOut(_))) => "reading it takes too long".to_owned(),
            Ok(_) => "the parser crashed on it".to_owned(),
            Err(error) => error.to_string(),
        };
        Self { found: Vec::new(), failure: Some(failure) }
    }

    fn read(rows: &Rows, failure: Option<String>) -> Self {
        let texts = rows.read(Table::Symbols, ["name", "kind", "parent_name"]);
        let columns =
            ["line_start", "line_end", "name_line", "name_column_start", "name_column_end"];
        let places = rows.read(Table::Symbols, columns);
        let text = |value: Read| value.text().map(ToOwned::to_owned);
        let number = |value: Read| value.number().and_then(|number| number.try_into().ok());
        let symbols = texts.zip(places).filter_map(|([name, kind, parent], place)| {
            let [line_start, line_end, name_line, name_column_start, name_column_end] =
                place.map(number);
            Some(Symbol {
                name: text(name)?,
                kind: text(kind)?,
                parent: text(parent),
                place: Place {
                    line_start: line_start?,
                    line_end: line_end?,
                    name_line: name_line?,
                    name_column_start: name_column_start?,
                    name_column_end: name_column_end?,
                },
            })
        });
        Self { found: symbols.collect(), failure }
    }

    /// Where the symbol is now, or why nobody can say.
    fn find(&self, wanted: &Indexed) -> Result<Place, String> {
        let parent = wanted.parent.unwrap_or_default();
        let same: Vec<_> = self
            .found
            .iter()
            .filter(|symbol| symbol.name == wanted.name && symbol.kind == wanted.kind)
            .filter(|symbol| symbol.parent.as_deref().unwrap_or_default() == parent)
            .collect();
        if let [only] = same[..] {
            return Ok(only.place);
        }
        let Indexed { file, name, kind, .. } = wanted;
        let name =
            if parent.is_empty() { format!("`{name}`") } else { format!("`{name}` in `{parent}`") };
        let changed = format!("{file} has changed since the last index");
        Err(match (&*same, &self.failure) {
            ([], Some(failure)) => {
                format!("{changed}, and {name} isn't found in it now: {failure}.")
            }
            ([], None) => format!("{changed}, and has no {kind} {name} any more."),
            (several, _) => format!(
                "{changed}, and has the {kind} {name} {} times now, so nobody can say which one was meant.",
                several.len()
            ),
        })
    }
}

/// A parser that crashes or never ends takes only its own thread with it.
struct File {
    path: String,
    text: String,
}

impl Work for File {
    type Output = Symbols;

    fn time_limit(&self, _: usize) -> Duration {
        Duration::from_secs(10)
    }

    fn read(&self, _: usize) -> Symbols {
        let Self { path, text } = self;
        // Without its setting, no file of a language has symbols in the index, and
        // nobody asks for them.
        let Some(language) = language_of(path, first_line(text), Languages::ALL).0 else {
            return Symbols::default();
        };
        let mut rows = Rows::default();
        let file = SourceFile {
            path,
            source: text,
            wants_clone_tokens: false,
            // The names of symbols don't depend on other files.
            projects: &Projects::default(),
            add_to: &|rows, _| rows.text(path),
        };
        let extracted = language.extract(&file, &mut rows);
        Symbols::read(&rows, extracted.failure)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD: Place = Place {
        line_start: 1,
        line_end: 3,
        name_line: 1,
        name_column_start: 16,
        name_column_end: 20,
    };

    struct Project {
        folder: tempfile::TempDir,
        db: Connection,
    }

    impl Project {
        fn with(file: &str, indexed: &str, now: &str) -> Self {
            let folder = tempfile::tempdir().unwrap();
            let db = Connection::open_in_memory().unwrap();
            db.execute_batch("CREATE TABLE files (path, content_hash)").unwrap();
            let add = "INSERT INTO files VALUES (?, ?)";
            db.execute(add, [file, &codemap_text::hash(indexed)]).unwrap();
            fs::write(folder.path().join(file), now).unwrap();
            Self { folder, db }
        }

        fn code(&self, file: &str, kind: &str, parent: Option<&str>) -> SymbolCode {
            let wanted = Indexed { file, name: "save", kind, parent, place: OLD };
            SymbolReader::new(&self.db, self.folder.path()).read(&wanted).unwrap()
        }
    }

    const SAVE: &str = "export function save() {\n  return 1;\n}\n";
    const OTHER: &str = "export function other() {\n  return 2;\n}\n";

    /// What stands in the file now, and the code that `save` has then.
    fn now(text: &str) -> SymbolCode {
        Project::with("a.ts", SAVE, text).code("a.ts", "function", None)
    }

    #[test]
    fn a_file_that_is_the_same_gives_its_lines() {
        let code = now(SAVE);
        assert_eq!(code.text.as_deref(), Some(SAVE.trim_ascii_end()));
        assert!(!code.is_stale && !code.is_missing && code.note.is_none());
    }

    #[test]
    fn a_symbol_that_has_moved_is_found_again() {
        let code = now(&format!("{OTHER}\n{SAVE}"));
        assert_eq!(code.text.as_deref(), Some(SAVE.trim_ascii_end()));
        assert_eq!((code.place.line_start, code.place.line_end, code.place.name_line), (5, 7, 5));
        assert!(code.is_stale && code.note.is_none());
    }

    #[test]
    fn a_symbol_that_has_changed_gives_its_code_of_now() {
        let code = now("export function save() {\n  return 1;\n  // more\n}\n");
        assert_eq!(code.text.unwrap().split('\n').count(), 4);
        assert_eq!(code.place.line_end, 4);
    }

    #[test]
    fn nothing_is_shown_that_could_be_something_else() {
        for (text, why) in [
            (OTHER, "a.ts has changed since the last index, and has no function `save` any more."),
            (
                "export const save = 1;",
                "a.ts has changed since the last index, and has no function `save` any more.",
            ),
            (
                "function save() {}\nfunction save() {}\n",
                "a.ts has changed since the last index, and has the function `save` 2 times now, so nobody can say which one was meant.",
            ),
        ] {
            let code = now(text);
            assert_eq!((code.text, code.note.as_deref()), (None, Some(why)), "{text}");
            assert_eq!(code.place, OLD);
            assert!(code.is_stale && !code.is_missing);
        }
        let broken = now("export function other( {").note.unwrap();
        assert!(broken.contains("`save` isn't found in it now: syntax error"), "{broken}");
    }

    #[test]
    fn overloads_are_one_symbol() {
        let code = now("function save(a: 1): 1;\nfunction save(a: any) {\n  return a;\n}\n");
        assert_eq!((code.place.line_start, code.place.line_end), (2, 4));
    }

    #[test]
    fn members_belong_to_their_class() {
        let text = "class A {\n  save() {}\n}\nclass B {\n  save() { return 2; }\n}\n";
        let project = Project::with("a.ts", SAVE, text);
        let code = project.code("a.ts", "method", Some("B"));
        assert_eq!(code.text.as_deref(), Some("  save() { return 2; }"));
        let gone = project.code("a.ts", "method", Some("C")).note.unwrap();
        assert!(gone.ends_with("has no method `save` in `C` any more."), "{gone}");
    }

    #[test]
    fn every_language_is_looked_through() {
        let python = Project::with("a.py", SAVE, "x = 1\ndef save():\n    return 1\n");
        let code = python.code("a.py", "function", None);
        assert_eq!(code.text.as_deref(), Some("def save():\n    return 1"));
        let text = Project::with("a.txt", SAVE, "save").code("a.txt", "function", None);
        assert!(text.note.is_some());
    }

    #[test]
    fn a_file_that_is_gone_is_missing() {
        let project = Project::with("a.ts", SAVE, SAVE);
        fs::remove_file(project.folder.path().join("a.ts")).unwrap();
        let code = project.code("a.ts", "function", None);
        assert!(code.is_missing && code.is_stale && code.text.is_none() && code.note.is_none());
    }
}
