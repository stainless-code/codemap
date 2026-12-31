//! Texts that name an export of TypeScript or JavaScript without importing it:
//! `["useEvent"]` in a list, a page of the documentation that shows how to import it,
//! a template that makes such names, the path of a file that has exports, and
//! `handler: src/server.handler` in the config of a service. Nobody
//! knows what comes of it, so only a text that can hardly mean something else counts.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use codemap_modules::paths::{folder_of, join};
use codemap_project::Config;
use codemap_text::js;
use memchr::memchr3_iter;
use memchr::memmem;
use regex::Regex;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::comments::Comments;
use crate::folders::own_paths;
use crate::names::{is_script, stem_of};
use crate::patterns::{Handler, handlers, has_commands};
use crate::words::is_distinctive;
use crate::{LineCounter, Problem, read_texts};

/// The first place in another file that names an export, in one of these ways.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScriptName {
    pub path: String,
    /// Nothing for all that the file has.
    pub name: Option<String>,
    pub named_in: String,
    pub line: u32,
    pub way: Way,
}

/// The one that says most comes first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Way {
    /// `"useEvent"`, and `handler: src/server.handler`
    Text,
    /// `` `create${kind}Component` ``
    Template,
    /// `resolve(folder, "runtime/server")` and `join(__dirname, "server.js")`
    Path,
}

struct Export {
    path: String,
    name: String,
    is_type: bool,
}

/// What can be named, by the name.
struct Exports {
    all: Vec<Export>,
    by_name: FxHashMap<String, Vec<usize>>,
    /// A test has many names in quotes, such as in the message that it expects. Only a
    /// path that starts at its own folder says for sure which file it means.
    tests: FxHashSet<String>,
    /// The files, by the last part of their paths, without extensions.
    files: FxHashMap<String, Vec<String>>,
    /// The folder and the name of each package, the deepest first.
    packages: Vec<(String, Option<String>)>,
}

/// What stands around the parts that only the running program knows.
struct Template<'a> {
    start: &'a str,
    end: &'a str,
}

/// `import type { Fetch as F } from "router/dom"`
static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^{}]*)\}\s*from\s*["']([^"'\n]+)["']"#,
    )
    .expect("a test reads it")
});
/// `class_name = "Room"`: Cloudflare makes objects of a class that the worker exports.
static CLASS_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\bclass_name["']?\s*[:=]\s*["']([\w$]+)["']"#).expect("a test reads it")
});
static TEMPLATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"`([\w$]*)\$\{[^`{}\n]*\}(?:[\w$]*\$\{[^`{}\n]*\})*([\w$]*)`")
        .expect("a test reads it")
});

pub fn find_script_names(
    db: &Connection,
    config: &Config,
    given: Option<&[String]>,
) -> Result<Vec<ScriptName>, Problem> {
    let exports = Exports::read(db)?;
    if exports.all.is_empty() {
        return Ok(Vec::new());
    }
    let is_read = |path: &str| {
        is_documentation(path) || is_script(path) || has_commands(path) || is_of_wrangler(path)
    };
    let found = read_texts(config, given, is_read, |text, named_in| {
        let places = if is_documentation(named_in) {
            exports.imported_in(text, |_| true)
        } else if is_script(named_in) {
            exports.named_in(text, named_in)
        } else {
            exports.run_by(text, named_in)
        };
        let mut lines = LineCounter { text, line: 1, start: 0 };
        let mut seen = FxHashSet::default();
        let mut found = Vec::new();
        for (at, thing) in places {
            if thing.path != named_in && seen.insert(thing) {
                found.push((thing, named_in.to_owned(), lines.at(at)));
            }
        }
        found
    })?;
    let mut first = BTreeMap::new();
    for (thing, named_in, line) in found {
        let place = (named_in, line);
        let known = first.entry(thing).or_insert_with(|| place.clone());
        if place < *known {
            *known = place;
        }
    }
    let names = first.into_iter().map(|(Thing { way, path, name }, (named_in, line))| ScriptName {
        path: path.to_owned(),
        name: name.map(str::to_owned),
        named_in,
        line,
        way,
    });
    Ok(names.collect())
}

/// What a place names, and how.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct Thing<'a> {
    way: Way,
    path: &'a str,
    name: Option<&'a str>,
}

impl Export {
    fn named(&self, way: Way) -> Thing<'_> {
        Thing { way, path: &self.path, name: Some(&self.name) }
    }
}

impl Exports {
    fn read(db: &Connection) -> rusqlite::Result<Self> {
        let mut all = Vec::new();
        let mut exports = db.prepare(
            "SELECT e.file_path, e.name, MIN(e.kind = 'type')
             FROM exports e CROSS JOIN files f ON f.path = e.file_path
             WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
               AND e.name NOT IN ('*', 'default')
             GROUP BY e.file_path, e.name",
        )?;
        let mut exports = exports.query([])?;
        while let Some(row) = exports.next()? {
            all.push(Export { path: row.get(0)?, name: row.get(1)?, is_type: row.get(2)? });
        }
        let mut by_name: FxHashMap<String, Vec<usize>> = FxHashMap::default();
        for (at, export) in all.iter().enumerate() {
            by_name.entry(export.name.clone()).or_default().push(at);
        }
        let mut files: FxHashMap<String, Vec<String>> = FxHashMap::default();
        for path in db
            .prepare(
                "SELECT path FROM files
                 WHERE language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
                   AND path IN (SELECT file_path FROM exports)",
            )?
            .query_map([], |row| row.get::<_, String>(0))?
        {
            let path = path?;
            files.entry(last_part(module_of(&path)).to_owned()).or_default().push(path);
        }
        let mut packages: Vec<(String, Option<String>)> = db
            .prepare(
                "SELECT declared_in, package_name FROM package_entries WHERE kind = 'package'",
            )?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        for (folder, _) in &mut packages {
            folder.truncate(folder.rfind('/').map_or(0, |slash| slash + 1));
        }
        packages.sort_by_key(|(folder, _)| std::cmp::Reverse(folder.len()));
        // The config of a test tool, as in `tests/vitest.config.ts`, says what it loads.
        let tests = db
            .prepare("SELECT path FROM test_files WHERE path NOT GLOB '*.config.*'")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Self { all, by_name, tests, files, packages })
    }

    fn named_in(&self, text: &str, named_in: &str) -> Vec<(usize, Thing<'_>)> {
        let mut found = self.beside(text, named_in);
        if !self.tests.contains(named_in) {
            found.extend(self.guessed_in(text, named_in));
        }
        if !found.is_empty() {
            let mut comments = Comments::new(named_in, text);
            found.sort_unstable();
            found.retain(|(at, _)| !comments.has(*at));
        }
        found
    }

    /// The exports that a config names as handlers. Its folder is where their paths begin.
    fn run_by(&self, text: &str, named_in: &str) -> Vec<(usize, Thing<'_>)> {
        let mut comments = Comments::new(named_in, text);
        let mut found = Vec::new();
        for Handler { at, module, export } in handlers(text).filter(|one| !comments.has(one.at)) {
            let module = join(folder_of(named_in), module);
            let same = self.exports_called(export).filter(|export| !export.is_type);
            let there = same.filter(|export| stem_of(&export.path) == module);
            found.extend(there.map(|export| (at, export.named(Way::Text))));
        }
        if is_of_wrangler(named_in) {
            let folder = match folder_of(named_in) {
                "." => String::new(),
                folder => format!("{folder}/"),
            };
            for class in CLASS_NAME.captures_iter(text) {
                let at = class.get(0).map_or(0, |all| all.start());
                if !comments.has(at) {
                    let same = self.exports_called(&class[1]);
                    let there = same.filter(|export| export.path.starts_with(&folder));
                    found.extend(there.map(|export| (at, export.named(Way::Text))));
                }
            }
        }
        found
    }

    /// The files of `join(__dirname, "lib", "server.js")`, which can be the build of a
    /// `lib/server.ts`.
    fn beside(&self, text: &str, named_in: &str) -> Vec<(usize, Thing<'_>)> {
        let mut found = Vec::new();
        for (at, written) in own_paths(text) {
            let written = join(folder_of(named_in), &written);
            let same = self.files.get(last_part(module_of(&written))).into_iter().flatten();
            let same = same.filter(|path| stem_of(path) == stem_of(&written));
            found.extend(same.map(|path| (at, Thing { way: Way::Path, path, name: None })));
        }
        found
    }

    /// Texts that most likely mean an export or a file.
    fn guessed_in(&self, text: &str, named_in: &str) -> Vec<(usize, Thing<'_>)> {
        let mut found = self.imported_in(text, |at| begins_a_text(&text[..at]));
        let is_near = |path: &str| self.package_of(path) == self.package_of(named_in);
        for (at, name) in names_before_quotes(text) {
            let before = text.as_bytes()[at - 1];
            if before == text.as_bytes()[at + name.len()] {
                let same = self.exports_called(name).filter(|export| !export.is_type);
                if is_distinctive(name) {
                    found.extend(same.map(|export| (at - 1, export.named(Way::Text))));
                }
            } else if before == b'/'
                && self.files.contains_key(stem_of(name))
                && let Some(start) = start_of_path(text, at)
            {
                let written = &text[start..at + name.len()];
                let mut fitting = self.files_at(written).filter(|path| is_near(path));
                if let (Some(path), None) = (fitting.next(), fitting.next()) {
                    found.push((start, Thing { way: Way::Path, path, name: None }));
                }
            }
        }
        for place in TEMPLATE.captures_iter(text) {
            let part = |group| place.get(group).map_or("", |part| part.as_str());
            let template = Template { start: part(1), end: part(2) };
            if template.says_something() {
                let at = place.get(0).map_or(0, |all| all.start());
                let fits = |export: &&Export| {
                    !export.is_type && template.fits(&export.name) && is_near(&export.path)
                };
                let made = self.all.iter().filter(fits);
                found.extend(made.map(|export| (at, export.named(Way::Template))));
            }
        }
        found
    }

    fn exports_called(&self, name: &str) -> impl Iterator<Item = &Export> {
        self.by_name.get(name).into_iter().flatten().map(|at| &self.all[*at])
    }

    /// `src/runtime/server.ts` for `runtime/server` and `../runtime/server.js`. One part
    /// alone could be anything.
    fn files_at(&self, written: &str) -> impl Iterator<Item = &str> {
        let is_step = |part: &&str| matches!(*part, "" | "." | "..");
        let parts: Vec<&str> = stem_of(written).split('/').skip_while(is_step).collect();
        let end = if parts.len() > 1 { parts.join("/") } else { String::new() };
        let same = self.files.get(last_part(&end)).into_iter().flatten().map(String::as_str);
        same.filter(move |path| {
            let start = module_of(path).strip_suffix(end.as_str());
            start.is_some_and(|start| start.is_empty() || start.ends_with('/'))
        })
    }

    /// What a page tells its readers to import. `counts` gets the place of an import.
    fn imported_in(&self, text: &str, counts: impl Fn(usize) -> bool) -> Vec<(usize, Thing<'_>)> {
        let mut found = Vec::new();
        for at in memmem::find_iter(text.as_bytes(), "import").filter(|at| counts(*at)) {
            let Some(import) = IMPORT.captures(&text[at..]) else { continue };
            let (Some(names), Some(source)) = (import.get(1), import.get(2)) else { continue };
            for name in names.as_str().split(',') {
                let name = name.trim_ascii();
                let name = name.strip_prefix("type ").unwrap_or(name).trim_ascii();
                let name = name.split_ascii_whitespace().next().unwrap_or_default();
                let same = self.exports_called(name);
                let there = same.filter(|export| self.is_from(&export.path, source.as_str()));
                found.extend(there.map(|export| (at + names.start(), export.named(Way::Text))));
            }
        }
        found
    }

    /// `@/lib/highlighter` for a `lib/highlighter.tsx`, and `router/dom` for all in the
    /// package `router`.
    fn is_from(&self, path: &str, source: &str) -> bool {
        let is_of_package = self.package_of(path).is_some_and(|(_, name)| {
            let rest = name.as_deref().and_then(|name| source.strip_prefix(name));
            rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        });
        let last = last_part(stem_of(source));
        is_of_package
            || source.contains('/') && !last.is_empty() && last_part(module_of(path)) == last
    }

    fn package_of(&self, path: &str) -> Option<&(String, Option<String>)> {
        self.packages.iter().find(|(folder, _)| path.starts_with(folder.as_str()))
    }
}

impl Template<'_> {
    /// `` `use${name}` `` fits every hook.
    fn says_something(&self) -> bool {
        const ENOUGH: usize = 6;
        self.start.len() + self.end.len() >= ENOUGH
            && !self.start.starts_with(|first: char| first.is_ascii_digit())
    }

    /// The part between has to be a word of its own: `createLazyIfComponent`.
    fn fits(&self, name: &str) -> bool {
        let between = name.strip_prefix(self.start).and_then(|rest| rest.strip_suffix(self.end));
        between.and_then(|between| between.chars().next()).is_some_and(|first| {
            self.start.is_empty() || self.start.ends_with(['_', '$']) || !first.is_lowercase()
        })
    }
}

/// Whether code that writes code goes on here: `"import { send } from '#app/mail';"`.
/// Only a template goes over several lines. Without semicolons, the line above can end
/// with the quote of another import.
fn begins_a_text(before: &str) -> bool {
    before.trim_end_matches([' ', '\t']).ends_with(['"', '\''])
        || before.trim_ascii_end().ends_with('`')
}

/// What an import of the file says: `lib/menu` for `lib/menu/index.ts`.
fn module_of(path: &str) -> &str {
    let stem = stem_of(path);
    stem.strip_suffix("/index").unwrap_or(stem)
}

fn last_part(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// `wrangler.toml`, `wrangler.dev.jsonc`
fn is_of_wrangler(path: &str) -> bool {
    let name = last_part(path);
    name.starts_with("wrangler")
        && [".toml", ".json", ".jsonc"].iter().any(|end| name.ends_with(end))
}

/// A list of changes also names what is gone.
fn is_documentation(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let is_page = name.rsplit_once('.').is_some_and(|(_, ending)| matches!(ending, "md" | "mdx"));
    let name = name.to_ascii_lowercase();
    is_page && !["change", "history", "release"].iter().any(|start| name.starts_with(start))
}

/// What stands before each quote, with its place: `server` of `"runtime/server"`. There
/// is a character before it. Most strings end with a name that nobody looks for, so this
/// is the first question.
fn names_before_quotes(text: &str) -> impl Iterator<Item = (usize, &str)> {
    memchr3_iter(b'"', b'\'', b'`', text.as_bytes()).filter_map(move |end| {
        let before = text.as_bytes()[..end].iter().rposition(|byte| !is_in_name(*byte))?;
        (before + 1 < end).then(|| (before + 1, &text[before + 1..end]))
    })
}

fn is_in_name(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"_$.-".contains(&byte) || !byte.is_ascii()
}

/// Where the string with the path begins whose last part is at `at`. An import is no
/// string that somebody hands on: the index follows it.
fn start_of_path(text: &str, at: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let before = bytes[..at].iter().rposition(|byte| !is_in_name(*byte) && *byte != b'/')?;
    let quote = if b"#@~".contains(&bytes[before]) { before.checked_sub(1)? } else { before };
    if !matches!(bytes[quote], b'"' | b'\'' | b'`') {
        return None;
    }
    let code = text[..quote].trim_ascii_end();
    let code = code.strip_suffix('(').unwrap_or(code).trim_ascii_end();
    let is_import = ["from", "import", "require"].iter().any(|word| {
        code.strip_suffix(word)
            .is_some_and(|rest| !rest.bytes().next_back().is_some_and(js::is_word))
    });
    (!is_import).then_some(before + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_ends_at_a_quote() {
        let text = "['useEvent', \"useIt now\", `lib/useOther`, ''] 'a";
        let found: Vec<_> = names_before_quotes(text).collect();
        assert_eq!(found, [(2, "useEvent"), (20, "now"), (31, "useOther")]);
    }

    #[test]
    fn a_template_fits_whole_words() {
        let template = |start, end| Template { start, end };
        assert!(template("createLazy", "Component").fits("createLazyIfComponent"));
        assert!(!template("createLazy", "Component").fits("createLazyComponent"));
        assert!(!template("handle", "").fits("handler"));
        assert!(template("", "Component").fits("lazyComponent"));
        assert!(!template("use", "").says_something());
    }

    #[test]
    fn an_import_below_another_is_no_text() {
        assert!(begins_a_text("write(\""));
        assert!(begins_a_text("const code = `\n  "));
        assert!(!begins_a_text("import { a } from \"./a\"\n"));
        assert!(!begins_a_text("import { a } from './a';\n"));
    }

    #[test]
    fn a_path_of_an_import_is_no_text() {
        let paths = |text: &str| -> Vec<String> {
            names_before_quotes(text)
                .filter_map(|(at, name)| Some(&text[start_of_path(text, at)?..at + name.len()]))
                .filter(|path| path.contains('/'))
                .map(str::to_owned)
                .collect()
        };
        assert_eq!(paths("resolve(dir, 'runtime/server')"), ["runtime/server"]);
        assert_eq!(
            paths("setup: ['./test/setup.ts'], '#app/types'"),
            ["./test/setup.ts", "app/types"]
        );
        assert_eq!(
            paths("from './a/b'; import('./a/b'); import \"./a/b\"; require('./a/b')"),
            [""; 0]
        );
    }

    #[test]
    fn pages_say_what_to_import() {
        let names = |text: &str| -> Vec<String> {
            IMPORT
                .captures(text)
                .iter()
                .map(|found| format!("{} {}", &found[1], &found[2]))
                .collect()
        };
        assert_eq!(names("import type { A as B } from \"x/y\";"), [" A as B  x/y"]);
        assert_eq!(names("import React, {\n  a,\n} from 'x'"), ["\n  a,\n x"]);
        assert_eq!(names("import x from 'x'"), [""; 0]);
        assert!(is_documentation("docs/a.mdx") && !is_documentation("CHANGELOG.md"));
    }
}
