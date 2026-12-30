//! Places that may mean the symbol and that no row changes. People look at
//! these by hand.

use std::collections::BTreeSet;
use std::sync::LazyLock;

use codemap_db::unfollowed;
use codemap_js::{Allocator, Source};
use codemap_text::{count, js};
use rayon::prelude::*;
use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};

use super::Site;
use super::exports::Exports;
use super::modules::{Lookup, Module, NAMESPACES};
use super::uses::{Question, Use, find_uses};
use crate::Place;
use crate::ask::Ask;
use crate::sources::{Sources, read_text};

pub(crate) struct Search<'a, 's> {
    pub(crate) ask: &'a Ask<'a>,
    pub(crate) sources: &'a Sources<'s>,
    pub(crate) lookup: &'a Lookup<'a>,
    pub(crate) exports: &'a Exports<'a>,
    pub(crate) old_name: &'a str,
}

/// Files whose code the index doesn't have.
#[derive(Default)]
pub(crate) struct Unseen {
    /// Vue, Svelte, Astro and MDX.
    pub(crate) scripts: Vec<String>,
    /// Each with the reason.
    pub(crate) unreadable: Vec<(String, String)>,
}

/// The uses in one file through modules that it loads. Nothing if the file can't
/// be read or parsed.
pub(crate) struct InFile {
    pub(crate) file: String,
    pub(crate) uses: Option<Vec<Use>>,
}

/// What the rows change, by the place of the name. `true` where a row makes
/// `{ old: new }` out of `{ old }`.
type Edited<'a> = FxHashMap<(&'a str, u32, u32), bool>;

impl Search<'_, '_> {
    /// `through_modules` are those of [`Self::uses_through_modules`].
    pub(crate) fn find(
        &self,
        sites: &[Site],
        through_modules: &[InFile],
        broken: &[String],
        unseen: &Unseen,
    ) -> Vec<Place> {
        let mut found = Found::default();
        let edited: Edited = sites
            .iter()
            .map(|site| {
                let place = (site.file, site.line, site.name_column(self.old_name));
                (place, site.after.contains(':'))
            })
            .collect();
        for InFile { file, uses } in through_modules {
            let Some(uses) = uses else {
                self.add_unchecked(file, &edited, &mut found);
                continue;
            };
            for one in uses {
                let row = edited.get(&(&**file, one.line, one.column));
                if row.is_none_or(|keeps_key| one.is_key && *keeps_key) {
                    found.add(file, one.line);
                }
            }
        }
        let files: FxHashSet<&str> = sites.iter().map(|site| site.file).collect();
        let mut files: Vec<&str> = files.into_iter().collect();
        files.sort_unstable();
        for file in files {
            for line in self.lines_in_docs(file) {
                found.add(file, line);
            }
        }
        self.find_in_docs_of_scripts(&mut found);
        for (file, line) in self.global_uses() {
            found.add(&file, line);
        }
        for file in broken {
            self.add_unchecked(file, &edited, &mut found);
        }
        let mut places = Vec::new();
        if self.is_seen_outside() {
            places.extend(unseen.unreadable.iter().map(|(file, reason)| Place {
                file_path: file.clone(),
                line_start: 1,
                reason: Some(format!("could not be read: {reason}")),
            }));
            for file in &unseen.scripts {
                let text = self.sources.text(file).unwrap_or_default();
                for line in lines_with(&text, |line| has_name(line, self.old_name)) {
                    found.add(file, line);
                }
            }
        }
        places.extend(found.sorted());
        sort(&mut places);
        places
    }

    pub(crate) fn uses_through_modules(&self) -> Vec<InFile> {
        let mut found = Vec::new();
        if !self.exports.definitions.iter().any(|file| self.exports.publishes(file)) {
            return found;
        }
        let namespaces = namespace_names(self.ask);
        let question = Question {
            old_name: self.old_name,
            exports: self.exports,
            lookup: self.lookup,
            namespaces: &namespaces,
        };
        let mut candidates: Vec<_> = self.files_with_modules(&namespaces).into_iter().collect();
        candidates.sort_unstable();
        for (file, is_certain) in candidates {
            let Some(text) = self.sources.text(&file) else {
                found.push(InFile { file, uses: None });
                continue;
            };
            let can_use = has_name(&text, self.old_name) && loads_module(&text);
            let is_passed_on = || is_certain && passes_module_on(&text, &namespaces);
            if !(can_use || is_passed_on()) {
                continue;
            }
            let arena = Allocator::default();
            let source = Source::read(&arena, &file, &text).filter(|it| !it.has_errors);
            let uses = source.map(|source| find_uses(&question, &arena, &file, &source));
            found.push(InFile { file, uses });
        }
        found
    }

    /// Every line with the name, because nobody can say more about the file.
    fn add_unchecked(&self, file: &str, edited: &Edited, found: &mut Found) {
        let lines = if let Some(text) = self.sources.text(file) {
            lines_with(&text, |line| has_name(line, self.old_name))
        } else {
            let known: Vec<u32> = self.ask.list(
                r#"SELECT line_start FROM "references" WHERE file_path = ? AND name = ?"#,
                [file, self.old_name],
                |row| row.get(0),
            );
            if known.is_empty() { vec![1] } else { known }
        };
        let edited: FxHashSet<u32> =
            edited.keys().filter(|(path, ..)| *path == file).map(|(_, line, _)| *line).collect();
        for line in lines.into_iter().filter(|line| !edited.contains(line)) {
            found.add(file, line);
        }
    }

    /// `@param {T} name` and the like, in the comments of JSDoc.
    fn lines_in_docs(&self, file: &str) -> Vec<u32> {
        let is_parameter = self.ask.has(
            "SELECT 1 FROM symbols WHERE file_path = ? AND name = ? AND kind = 'param'",
            [file, self.old_name],
        );
        let is_type = |line: &str| names_in_docs(line, self.old_name, is_parameter);
        let text = self.sources.text(file);
        text.map_or_else(Vec::new, |text| self.lines_of_docs(file, &text, is_type))
    }

    /// Lines in comments of JSDoc.
    fn lines_of_docs(&self, file: &str, text: &str, is_meant: impl Fn(&str) -> bool) -> Vec<u32> {
        let has_one = !lines_with(text, &is_meant).is_empty();
        let Some(tree) = has_one.then(|| self.sources.tree(file)).flatten() else {
            return Vec::new();
        };
        let docs = tree.program.comments.iter().filter(|comment| comment.is_jsdoc());
        docs.flat_map(|comment| {
            let first = tree.lines.line(comment.span.start);
            let lines = lines_with(comment.content_span().source_text(tree.text), &is_meant);
            lines.into_iter().map(move |line| first + line - 1)
        })
        .collect()
    }

    /// `import("./lib").T` in the JSDoc of JavaScript, where it is the only way to
    /// name a type of another file. The index doesn't read comments.
    fn find_in_docs_of_scripts(&self, found: &mut Found) {
        if !self.exports.definitions.iter().any(|file| self.exports.publishes(file)) {
            return;
        }
        let files = self.ask.texts(
            "SELECT path FROM files WHERE language IN ('js', 'jsx', 'mjs', 'cjs') ORDER BY path",
            [],
        );
        let (root, name) = (self.sources.root(), self.old_name);
        let with_name = |file: String| {
            let text = read_text(root, &file)?;
            (text.contains("import(") && has_name(&text, name)).then_some((file, text))
        };
        let texts: Vec<(String, String)> = files.into_par_iter().filter_map(with_name).collect();
        if texts.is_empty() {
            return;
        }
        let exposed = self.files_that_expose(&|load| {
            self.lookup.follow(&load.file, &load.source, load.path.as_deref())
        });
        for (file, text) in texts {
            let is_meant = |line: &str| {
                imports_in_docs(line, self.old_name).any(|specifier| {
                    let module = self.lookup.resolve(&file, specifier);
                    module.is_some_and(|module| exposed.leads_to(&module))
                })
            };
            for line in self.lines_of_docs(&file, &text, is_meant) {
                found.add(&file, line);
            }
        }
    }

    /// Uses of a name that a file without imports and exports gives to all.
    fn global_uses(&self) -> Vec<(String, u32)> {
        if self.exports.definitions.iter().all(|file| self.ask.is_module(file)) {
            return Vec::new();
        }
        self.ask.list(
            r#"SELECT r.file_path, r.line_start FROM "references" r
               JOIN bindings b ON b.reference_id = r.id
               WHERE r.name = ? AND b.resolution_kind = 'unresolved'
                 AND r.unindexed_scope_local_id IS NULL"#,
            [self.old_name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
    }

    fn is_seen_outside(&self) -> bool {
        self.exports.definitions.iter().any(|file| {
            self.exports.publishes(file)
                || !(self.ask.is_module(file) || self.sources.has_own_names(file))
        })
    }

    /// Files that could hold a module with the symbol in it, and whether an
    /// import says so for certain.
    fn files_with_modules(&self, namespaces: &FxHashSet<String>) -> FxHashMap<String, bool> {
        let follow =
            |load: &Load| self.lookup.follow(&load.file, &load.source, load.path.as_deref());
        let exposed = self.files_that_expose(&follow);
        let mut files = FxHashMap::default();
        let mut add_loads = |loads: Vec<Load>| {
            for load in loads {
                if files.get(&load.file) == Some(&true) {
                    continue;
                }
                if let Some(module) = follow(&load).filter(|module| exposed.leads_to(module)) {
                    files.insert(load.file, !module.is_unknown());
                }
            }
        };
        add_loads(self.loads(
            "SELECT i.file_path, i.source, i.resolved_path FROM imports i WHERE i.kind = 'require'
             UNION SELECT i.file_path, i.source, i.resolved_path
             FROM import_specifiers s JOIN imports i ON i.id = s.import_id
             WHERE s.kind = 'namespace'
             UNION SELECT file_path, source_text, resolved_path
             FROM dynamic_imports WHERE source_kind = 'literal'",
            [],
        ));
        let mut names: Vec<&str> = namespaces.iter().map(String::as_str).collect();
        names.sort_unstable();
        for name in &names {
            add_loads(self.imports_of(name));
        }
        // What the index followed is in the rows already.
        let linked = self.files_that_expose(&|load| load.path.as_deref().map(Module::file));
        let mut loads = self.imports_of(self.old_name);
        loads.extend(self.loads(
            "SELECT file_path, re_export_source, re_export_resolved_path
             FROM exports WHERE is_re_export = 1 AND re_export_imported_name = ?",
            [self.old_name],
        ));
        loads.retain(|load| load.path.as_ref().is_none_or(|path| !linked.files.contains(path)));
        add_loads(loads);
        // `import("./lib").core.fn` in a type: its first name belongs to another
        // module.
        let in_types = |name: &str| {
            self.ask.texts(
                r#"SELECT DISTINCT file_path FROM "references"
                   WHERE name = ? AND unindexed_scope_local_id IS NOT NULL"#,
                [name],
            )
        };
        let mocks = self.ask.texts(
            "SELECT DISTINCT file_path FROM calls
             WHERE callee_name LIKE '%mock%' OR callee_name LIKE '%Actual'
             UNION
             SELECT s.file_path FROM symbols s
             JOIN scopes sc ON sc.file_path = s.file_path AND sc.local_id = s.scope_local_id
             WHERE s.name = ? AND sc.kind = 'namespace'",
            [self.old_name],
        );
        for file in names.iter().copied().chain([self.old_name]).flat_map(in_types).chain(mocks) {
            files.entry(file).or_insert(false);
        }
        files
    }

    fn loads(&self, sql: &str, values: impl rusqlite::Params) -> Vec<Load> {
        let sql = format!(
            "WITH loads(file, source, path) AS ({sql})
             SELECT * FROM loads WHERE file NOT IN {}",
            unfollowed::OTHER_LANGUAGES
        );
        self.ask.list(&sql, values, |row| {
            Ok(Load { file: row.get(0)?, source: row.get(1)?, path: row.get(2)? })
        })
    }

    fn imports_of(&self, name: &str) -> Vec<Load> {
        self.loads(
            "SELECT i.file_path, i.source, i.resolved_path
             FROM import_specifiers s JOIN imports i ON i.id = s.import_id
             WHERE s.imported_name = ?",
            [name],
        )
    }

    /// The definitions, and every file that passes one of them on.
    fn files_that_expose(&self, module_of: &dyn Fn(&Load) -> Option<Module>) -> Exposure {
        let mut by_file: FxHashMap<String, Vec<String>> = FxHashMap::default();
        let mut by_package: FxHashMap<String, Vec<String>> = FxHashMap::default();
        let sql = format!(
            "SELECT file_path, re_export_source, re_export_resolved_path FROM exports
             WHERE is_re_export = 1 AND re_export_source IS NOT NULL
             UNION
             SELECT e.file_path, n.source, n.resolved_path FROM {NAMESPACES} n
             JOIN exports e ON e.file_path = n.file_path
               AND n.local_name = COALESCE(e.re_export_imported_name, e.name)
             WHERE e.is_re_export = 0"
        );
        for load in self.loads(&sql, []) {
            let Some(Module { file, package }) = module_of(&load) else { continue };
            if let Some(file) = file {
                by_file.entry(file.to_string()).or_default().push(load.file.clone());
            }
            if let Some(package) = package {
                by_package.entry(package.to_string()).or_default().push(load.file);
            }
        }
        let mut exposure = Exposure::default();
        let mut open: Vec<String> = self.exports.definitions.iter().cloned().collect();
        while let Some(file) = open.pop() {
            if !exposure.files.insert(file.clone()) {
                continue;
            }
            open.extend(by_file.remove(&file).unwrap_or_default());
            if let Some(package) = self.lookup.package_of(&file) {
                open.extend(by_package.remove(&*package).unwrap_or_default());
                exposure.packages.insert(package.to_string());
            }
        }
        exposure
    }
}

/// An import, and where it led to.
struct Load {
    file: String,
    source: String,
    path: Option<String>,
}

#[derive(Default)]
struct Exposure {
    files: FxHashSet<String>,
    packages: FxHashSet<String>,
}

impl Exposure {
    fn leads_to(&self, module: &Module) -> bool {
        module.is_unknown()
            || module.file.as_ref().is_some_and(|file| self.files.contains(&**file))
            || module.package.as_ref().is_some_and(|package| self.packages.contains(&**package))
    }
}

/// Lines, each of them once.
#[derive(Default)]
struct Found(BTreeSet<(String, u32)>);

impl Found {
    fn add(&mut self, file: &str, line: u32) {
        self.0.insert((file.to_owned(), line));
    }

    fn sorted(self) -> Vec<Place> {
        in_order(self.0)
    }
}

pub(crate) fn in_order(places: BTreeSet<(String, u32)>) -> Vec<Place> {
    let mut places: Vec<_> = places
        .into_iter()
        .map(|(file_path, line)| Place { file_path, line_start: line.into(), reason: None })
        .collect();
    sort(&mut places);
    places
}

/// The order of JavaScript differs from the one of bytes.
pub(crate) fn sort(places: &mut [Place]) {
    places.sort_by(|a, b| js::compare(&a.file_path, &b.file_path));
}

/// Names under which some file exports a whole module.
fn namespace_names(ask: &Ask) -> FxHashSet<String> {
    let sql = format!(
        "SELECT name FROM exports
         WHERE is_re_export = 1 AND re_export_imported_name IS NULL AND name != '*'
         UNION
         SELECT e.name FROM {NAMESPACES} n
         JOIN exports e ON e.file_path = n.file_path
           AND n.local_name = COALESCE(e.re_export_imported_name, e.name)
         WHERE e.is_re_export = 0"
    );
    ask.texts(&sql, []).into_iter().collect()
}

/// Files with a syntax error in which the name stands, or that can't be read.
pub(crate) fn broken_files(ask: &Ask, sources: &Sources, name: &str) -> Vec<String> {
    let sql = format!(
        "SELECT DISTINCT file_path FROM parse_errors
         WHERE file_path NOT IN {} ORDER BY file_path",
        unfollowed::OTHER_LANGUAGES
    );
    let mut files = ask.texts(&sql, []);
    files.retain(|file| sources.text(file).is_none_or(|text| has_name(&text, name)));
    files
}

fn lines_with(text: &str, is_meant: impl Fn(&str) -> bool) -> Vec<u32> {
    let lines = text.split('\n').enumerate();
    lines.filter(|(_, line)| is_meant(line)).map(|(index, _)| count(index) + 1).collect()
}

const fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$')
}

/// The places of a whole name. Letters outside of ASCII end one, as `\w` does.
fn places_of<'t>(text: &'t str, name: &'t str) -> impl Iterator<Item = usize> + 't {
    let bytes = text.as_bytes();
    text.match_indices(name).map(|(at, _)| at).filter(move |&at| {
        let before = at.checked_sub(1).map(|before| bytes[before]);
        let after = bytes.get(at + name.len());
        !before.is_some_and(is_name_byte) && !after.copied().is_some_and(is_name_byte)
    })
}

fn has_name(text: &str, name: &str) -> bool {
    places_of(text, name).next().is_some()
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a valid pattern")
}

fn loads_module(text: &str) -> bool {
    static LOADS: LazyLock<Regex> =
        LazyLock::new(|| regex(r"(?i-u:\bimport\b|\bfrom\b|\brequire|mock|\bmodule\b)"));
    LOADS.is_match(text)
}

/// Whether a module, as an object, goes somewhere else than into `L.name`.
fn passes_module_on(text: &str, namespaces: &FxHashSet<String>) -> bool {
    static CALLED: LazyLock<Regex> = LazyLock::new(|| regex(r"(?-u:\b)(?:require|import)\s*\("));
    static WHOLE: LazyLock<Regex> = LazyLock::new(|| regex(r"\*\s*as\s+((?-u:[\w$])+)"));
    static AS: LazyLock<Regex> = LazyLock::new(|| regex(r"(?-u:\b)as\s+$"));
    let is_passed_on = |name: &str| {
        places_of(text, name).any(|at| {
            let rest = text[at + name.len()..].trim_start_matches(js::is_space);
            !rest.starts_with(['.', '?', '!']) && !AS.is_match(last_part(&text[..at]))
        })
    };
    CALLED.is_match(text)
        || WHOLE.captures_iter(text).any(|import| is_passed_on(&import[1]))
        || namespaces.iter().any(|name| is_passed_on(name))
}

/// Enough to see the word in front.
fn last_part(text: &str) -> &str {
    let word = js::trim_end(text).len();
    let start = word.saturating_sub(4);
    &text[(0..=start).rev().find(|at| text.is_char_boundary(*at)).unwrap_or(0)..]
}

/// The modules in `import("./lib").T`, for one name after them.
fn imports_in_docs<'t>(line: &'t str, name: &'t str) -> impl Iterator<Item = &'t str> {
    static IMPORT: LazyLock<Regex> =
        LazyLock::new(|| regex(r#"(?-u:\b)import\(\s*(?:"([^"]+)"|'([^']+)')\s*\)\s*\.\s*"#));
    IMPORT.captures_iter(line).filter_map(move |import| {
        let rest = &line[import.get(0)?.end()..];
        let is_named = places_of(rest, name).next() == Some(0);
        let module = import.get(1).or_else(|| import.get(2))?;
        is_named.then(|| module.as_str())
    })
}

fn is_after_tag(before: &str) -> bool {
    static TAG: LazyLock<Regex> =
        LazyLock::new(|| regex(r"@(?:see|throws|extends|augments|implements)\s+$"));
    TAG.is_match(before)
}

/// Whether a comment of JSDoc uses a type with this name, as JavaScript does. A
/// `{@link T}` is none, and neither is `{lib.T}`.
pub(crate) fn uses_type_in_docs(comment: &str, name: &str) -> bool {
    places_of(comment, name).any(|at| {
        let before = &comment[..at];
        let is_member = before.ends_with('.') && !before.ends_with("...");
        !is_member && (is_after_tag(last_line(before)) || is_in_type(before))
    })
}

fn last_line(text: &str) -> &str {
    text.rsplit('\n').next().unwrap_or(text)
}

/// Whether a text ends within `{…}`, also when that has braces of its own.
fn is_in_type(text: &str) -> bool {
    let mut open = Vec::new();
    for (at, byte) in text.bytes().enumerate() {
        match byte {
            b'{' => open.push(at),
            b'}' => drop(open.pop()),
            _ => {}
        }
    }
    open.first().is_some_and(|at| !text[at + 1..].starts_with('@'))
}

/// Whether JSDoc means a type or a parameter with this name.
fn names_in_docs(line: &str, name: &str, is_parameter: bool) -> bool {
    static TEMPLATE: LazyLock<Regex> = LazyLock::new(|| regex(r"@template\s+(?:\{.*\}\s+)?\[?$"));
    static PARAMETER: LazyLock<Regex> = LazyLock::new(|| regex(r"@param\s+(?:\{.*\}\s+)?\[?$"));
    places_of(line, name).any(|at| {
        let before = &line[..at];
        let is_in_braces = before.rfind('{') > before.rfind('}');
        is_in_braces
            || is_after_tag(before)
            || TEMPLATE.is_match(before)
            || (is_parameter && PARAMETER.is_match(before))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_whole() {
        for text in ["fn", "(fn)", "a.fn;", "éfn", "fnx fn"] {
            assert!(has_name(text, "fn"), "{text}");
        }
        for text in ["$fn", "fn$", "xfn", "fn_", "f n", ""] {
            assert!(!has_name(text, "fn"), "{text}");
        }
    }

    #[test]
    fn docs_name_types_and_parameters() {
        for line in [
            " * @param {T} x",
            " * @returns {Promise<Map<string, T>>}",
            " * {@link T}",
            " * @see  T",
            " * @template {string} [T=1]",
        ] {
            assert!(names_in_docs(line, "T", false), "{line}");
        }
        for line in [" * T", " * {x} T", " * @returns T", " * @param {x} T"] {
            assert!(!names_in_docs(line, "T", false), "{line}");
        }
        assert!(names_in_docs(" * @param {x} [T=4]", "T", true));
        assert!(names_in_docs(" * @param T", "T", true));
    }

    #[test]
    fn docs_of_javascript_use_types() {
        for comment in [
            "* @type {T}",
            "* @typedef {{ a: { b: 1 },\n * c: T }} X",
            "* @param {...T} x",
            "* @extends T",
            "* @returns {Map<string,\n *   T>}",
        ] {
            assert!(uses_type_in_docs(comment, "T"), "{comment}");
        }
        for comment in ["* T", "* {@link T}", "* @type {lib.T}", "* @type {a} T", "* @returns T"] {
            assert!(!uses_type_in_docs(comment, "T"), "{comment}");
        }
    }

    #[test]
    fn docs_import_types() {
        let found = |line| imports_in_docs(line, "T").collect::<Vec<_>>();
        assert_eq!(found(" * @type {import('./a').T | import( \"./b\" ) . T<U>}"), ["./a", "./b"]);
        assert_eq!(found(" * {import('./a').U<T>} {import('./b').Tx} import('./c')"), [""; 0]);
    }

    #[test]
    fn knows_when_a_module_goes_somewhere() {
        let none = FxHashSet::default();
        let start = "import * as L from './l';";
        for code in
            ["use(L)", "x = { L }", "L", "const a = require('b')", "a = (await import ('b'))"]
        {
            assert!(passes_module_on(&format!("{start} {code}"), &none), "{code}");
        }
        for code in ["L.fn()", "L ?.fn()", "L!.fn()", "x.y(L\n  .fn)", "XL", ""] {
            assert!(!passes_module_on(&format!("{start} {code}"), &none), "{code}");
        }
        assert!(passes_module_on("export { core }", &FxHashSet::from_iter(["core".to_owned()])));
    }
}
