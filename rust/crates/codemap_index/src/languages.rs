//! The one place that knows the languages. Each says which files are its own,
//! and makes rows of them.

use codemap_css::Stylesheet;
use codemap_db::rows::{Cell, Rows, Table};
use codemap_js::{Allocator, FileRows, ParseErrorRow, ScriptRows};
use codemap_project::Languages;
use codemap_text::{CloneTokens, Marker};

use crate::projects::Projects;
use crate::rows::{
    add_decorators, add_script, add_script_parts, add_stylesheet, add_symbols, add_test_suites,
};

pub(crate) trait Language: Sync {
    /// What `files.language` says about such a file. Nothing for a file of
    /// another language.
    fn name_of(&self, path: &str, first_line: &str) -> Option<&'static str>;

    fn extract(&self, file: &SourceFile, rows: &mut Rows) -> Extracted;

    /// Adds only the rows that say which other files it loads, and which tests it
    /// has. `place` is the path of the file.
    fn add_imports_and_tests(&self, file: &SourceFile, rows: &mut Rows, place: Cell);

    /// In the message when it crashes.
    fn parser(&self) -> &'static str {
        "parser"
    }
}

/// A file before anybody has looked into it.
pub(crate) struct SourceFile<'a> {
    pub(crate) path: &'a str,
    pub(crate) source: &'a str,
    pub(crate) wants_clone_tokens: bool,
    /// What the other files say, for the languages that the config asks for.
    pub(crate) projects: &'a Projects,
    /// Adds its row in `files`, which has to be the first one.
    pub(crate) add_to: &'a dyn Fn(&mut Rows, HasSideEffects) -> Cell,
}

impl SourceFile<'_> {
    fn modules(&self) -> impl codemap_python::Modules {
        self.projects.python.as_ref().map(|project| project.seen_from(self.path))
    }

    fn packages(&self) -> impl codemap_go::Packages {
        self.projects.go.as_ref().map(|project| project.seen_from(self.path))
    }
}

/// Whether importing the file does something by itself.
pub(crate) type HasSideEffects = bool;

#[derive(Default)]
pub(crate) struct Extracted {
    /// Why the rows may not be all there is.
    pub(crate) failure: Option<String>,
    pub(crate) clone_tokens: Option<CloneTokens>,
    /// If the language knows better than a search for `TODO:` in the text.
    pub(crate) markers: Option<Vec<Marker>>,
}

impl From<codemap_facts::Extracted> for Extracted {
    fn from(found: codemap_facts::Extracted) -> Self {
        let codemap_facts::Extracted { failure, clone_tokens, markers } = found;
        Self { failure, clone_tokens, markers: Some(markers) }
    }
}

struct Script;
struct ScriptParts;
struct Css;
/// Only with the setting `python`.
struct Python;
/// Only with the setting `go`.
struct Go;
/// Only with the setting `rust`.
struct Rust;
/// Only with the setting `moreLanguages`.
struct Structure(codemap_structure::Language);

static MORE: [Structure; codemap_structure::Language::ALL.len()] =
    [Structure(codemap_structure::Language::Java)];

/// The first one that takes a file reads it. The others are read as text.
const LANGUAGES: [&dyn Language; 3] = [&Script, &Css, &ScriptParts];

/// Who reads this file, and what `files.language` says about it.
pub(crate) fn language_of(
    path: &str,
    first_line: &str,
    languages: Languages,
) -> (Option<&'static dyn Language>, &'static str) {
    let python = languages.python.then_some(&Python as &'static dyn Language);
    let go = languages.go.then_some(&Go as &'static dyn Language);
    let rust = languages.rust.then_some(&Rust as &'static dyn Language);
    let more = MORE.iter().filter(|_| languages.more).map(|one| one as &'static dyn Language);
    for language in LANGUAGES.into_iter().chain(python).chain(go).chain(rust).chain(more) {
        if let Some(name) = language.name_of(path, first_line) {
            return (Some(language), name);
        }
    }
    (None, text_format(path))
}

fn extension(path: &str) -> String {
    std::path::Path::new(path).extension().unwrap_or_default().to_string_lossy().to_lowercase()
}

impl Language for Script {
    fn name_of(&self, path: &str, _: &str) -> Option<&'static str> {
        let extension = extension(path);
        ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]
            .into_iter()
            .find(|one| *one == extension)
    }

    fn extract(&self, file: &SourceFile, rows: &mut Rows) -> Extracted {
        let arena = Allocator::new();
        let (found, clone_tokens): (FileRows, _) = if file.wants_clone_tokens {
            let (found, tokens) =
                codemap_js::extract_with_clone_tokens(&arena, file.source, file.path);
            (found, Some(tokens))
        } else {
            (codemap_js::extract(&arena, file.source, file.path), None)
        };
        let path = (file.add_to)(rows, found.has_side_effects);
        let failure = add_errors(rows, path, &found.parse_errors);
        add_script(rows, path, &found);
        Extracted { failure, clone_tokens, markers: None }
    }

    fn add_imports_and_tests(&self, file: &SourceFile, rows: &mut Rows, place: Cell) {
        let arena = Allocator::new();
        let FileRows {
            imports,
            import_specifiers,
            exports,
            dynamic_imports,
            test_suites,
            mut symbols,
            decorators,
            ..
        } = codemap_js::extract(&arena, file.source, file.path);
        let parts = ScriptRows {
            imports,
            import_specifiers,
            exports,
            dynamic_imports,
            ..Default::default()
        };
        // They tell which imports only bring types.
        symbols.retain(|symbol| symbol.scope_local_id.unwrap_or(0) == 0);
        add_symbols(rows, place, &symbols);
        add_decorators(rows, place, &decorators, &symbols);
        add_script_parts(rows, place, &parts);
        add_test_suites(rows, place, &test_suites);
    }
}

/// Vue with its templates. Of Svelte, Astro and MDX only what the scripts import.
impl Language for ScriptParts {
    fn name_of(&self, path: &str, _: &str) -> Option<&'static str> {
        codemap_js::has_script_parts(path).then(|| text_format(path))
    }

    fn extract(&self, file: &SourceFile, rows: &mut Rows) -> Extracted {
        let arena = Allocator::new();
        if let Some(found) = codemap_js::extract_component_file(&arena, file.source, file.path) {
            let path = (file.add_to)(rows, false);
            let failure = add_errors(rows, path, &found.parse_errors);
            add_script(rows, path, &found);
            return Extracted { failure, ..Extracted::default() };
        }
        let parts: Option<ScriptRows> =
            codemap_js::extract_script_parts(&arena, file.source, file.path);
        let path = (file.add_to)(rows, false);
        let Some(parts) = parts else { return Extracted::default() };
        let failure = add_errors(rows, path, &parts.parse_errors);
        add_script_parts(rows, path, &parts);
        Extracted { failure, ..Extracted::default() }
    }

    fn add_imports_and_tests(&self, file: &SourceFile, rows: &mut Rows, place: Cell) {
        let arena = Allocator::new();
        if let Some(parts) = codemap_js::extract_script_parts(&arena, file.source, file.path) {
            add_script_parts(rows, place, &parts);
        }
    }
}

impl Language for Css {
    fn name_of(&self, path: &str, _: &str) -> Option<&'static str> {
        (extension(path) == "css").then_some("css")
    }

    fn extract(&self, file: &SourceFile, rows: &mut Rows) -> Extracted {
        let path = (file.add_to)(rows, false);
        if codemap_css::is_too_deep(file.source) {
            let failure = add_failure(rows, path, "the CSS parser crashed on this file");
            return Extracted { failure: Some(failure), ..Extracted::default() };
        }
        let sheet: Stylesheet = codemap_css::extract(file.source, file.path);
        add_errors(rows, path, &[]);
        add_stylesheet(rows, path, &sheet);
        Extracted::default()
    }

    fn add_imports_and_tests(&self, file: &SourceFile, rows: &mut Rows, place: Cell) {
        if !codemap_css::is_too_deep(file.source) {
            let Stylesheet { imports, .. } = codemap_css::extract(file.source, file.path);
            add_stylesheet(rows, place, &Stylesheet { imports, ..Stylesheet::default() });
        }
    }

    fn parser(&self) -> &'static str {
        "CSS parser"
    }
}

impl Language for Python {
    fn name_of(&self, path: &str, first_line: &str) -> Option<&'static str> {
        codemap_python::is_python(path, first_line).then_some(codemap_python::LANGUAGE)
    }

    fn extract(&self, file: &SourceFile, rows: &mut Rows) -> Extracted {
        let SourceFile { source, path, wants_clone_tokens, add_to, .. } = *file;
        codemap_python::extract(source, path, rows, add_to, wants_clone_tokens, &file.modules())
            .into()
    }

    fn add_imports_and_tests(&self, file: &SourceFile, rows: &mut Rows, place: Cell) {
        let SourceFile { source, path, .. } = file;
        codemap_python::add_imports_and_tests(source, path, rows, place, &file.modules());
    }
}

impl Language for Go {
    fn name_of(&self, path: &str, _: &str) -> Option<&'static str> {
        codemap_go::is_go(path).then_some(codemap_go::LANGUAGE)
    }

    fn extract(&self, file: &SourceFile, rows: &mut Rows) -> Extracted {
        let SourceFile { source, path, wants_clone_tokens, add_to, .. } = *file;
        codemap_go::extract(source, path, rows, add_to, wants_clone_tokens, &file.packages()).into()
    }

    fn add_imports_and_tests(&self, file: &SourceFile, rows: &mut Rows, place: Cell) {
        let SourceFile { source, path, .. } = file;
        codemap_go::add_imports_and_tests(source, path, rows, place, &file.packages());
    }
}

impl Language for Rust {
    fn name_of(&self, path: &str, _: &str) -> Option<&'static str> {
        codemap_rust::is_rust(path).then_some(codemap_rust::LANGUAGE)
    }

    fn extract(&self, file: &SourceFile, rows: &mut Rows) -> Extracted {
        let place = (file.add_to)(rows, false);
        codemap_rust::extract(file.source, rows, place, file.wants_clone_tokens).into()
    }

    fn add_imports_and_tests(&self, file: &SourceFile, rows: &mut Rows, place: Cell) {
        // Its names say which files it needs.
        codemap_rust::extract(file.source, rows, place, false);
    }
}

impl Language for Structure {
    fn name_of(&self, path: &str, _: &str) -> Option<&'static str> {
        (codemap_structure::Language::of(path) == Some(self.0)).then(|| self.0.name())
    }

    fn extract(&self, file: &SourceFile, rows: &mut Rows) -> Extracted {
        (file.add_to)(rows, false);
        let SourceFile { source, path, wants_clone_tokens, .. } = *file;
        codemap_structure::extract(self.0, source, path, rows, wants_clone_tokens).into()
    }

    /// Nobody follows its imports yet.
    fn add_imports_and_tests(&self, _: &SourceFile, _: &mut Rows, _: Cell) {}
}

/// Gives the text for the first error.
fn add_errors(rows: &mut Rows, path: Cell, errors: &[ParseErrorRow]) -> Option<String> {
    rows.table(Table::ParseErrors, errors, |row, error| {
        row.add(&[&path, &error.line, &error.column, &error.message, &Cell::Null]);
    });
    errors.first().map(|error| format!("syntax error: {}", error.message))
}

/// For a parser that didn't come to an end.
pub(crate) fn add_failure(rows: &mut Rows, path: Cell, failure: &str) -> String {
    let message = format!("parser threw: {failure}");
    rows.table(Table::ParseErrors, [()], |row, ()| {
        row.add(&[&path, &0_u32, &0_u32, &message, &Cell::Null]);
    });
    message
}

/// What nobody reads has a name too, as far as its ending is known.
fn text_format(path: &str) -> &'static str {
    match &*extension(path) {
        "md" => "md",
        "mdx" => "mdx",
        "vue" => "vue",
        "svelte" => "svelte",
        "astro" => "astro",
        "mdc" => "mdc",
        "yml" | "yaml" => "yaml",
        "toml" => "toml",
        "prisma" => "prisma",
        "txt" => "txt",
        "json" | "jsonc" => "json",
        "sh" => "sh",
        _ => "text",
    }
}
