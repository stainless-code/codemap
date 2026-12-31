//! Places that name a moved file and that aren't imports: paths in configs,
//! scripts and texts, patterns, and imports put together at run time.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::path::Path;
use std::sync::Arc;
use std::sync::LazyLock;

use codemap_glob::Globs;
use codemap_js::{Lines, has_script_parts};
use codemap_modules::paths::{folder_of, join, name_of};
use codemap_modules::{ImportKind, Modules, split_ending, written_endings};
use codemap_project::{Config, paths};
use codemap_search::files::{self, Problem as Unread};
use codemap_text::{count, js};
use rayon::prelude::*;
use regex::Regex;
use rustc_hash::FxHashSet;

use super::answer::{LeftAlone, MovedFile};
use super::plan::Plan;
use crate::Problem;
use crate::ask::Ask;

/// A larger file was written by a tool.
pub(super) const BIGGEST: u64 = 1_000_000;

/// Folders that a build writes to. What is in them has the name of its source.
const BUILT: [&str; 6] = ["build", "cjs", "dist", "esm", "lib", "out"];

pub(super) struct Mentions<'a> {
    pub(super) ask: &'a Ask<'a>,
    pub(super) config: &'a Config,
    /// The real folder of the project.
    pub(super) root: &'a Path,
    pub(super) plan: &'a Plan,
    pub(super) before: &'a Modules,
    pub(super) after: &'a Modules,
    /// The names of modules that somebody has decided about: file, line, column.
    pub(super) known: &'a FxHashSet<(String, u32, u32)>,
    /// Names that imports had for the moved files.
    pub(super) lost: &'a BTreeMap<String, String>,
    /// Modules of Python, such as `app.tools`, with their files.
    pub(super) python: &'a BTreeMap<String, String>,
}

/// What a thread needs.
struct Search<'a> {
    root: &'a Path,
    plan: &'a Plan,
    packages: FxHashSet<String>,
    /// The path that moves, without the ending of code.
    stem: &'a str,
    name: &'a str,
    in_quotes: Regex,
    import_names: Option<Regex>,
    /// Those that lead to another file from somewhere else.
    shared: FxHashSet<String>,
    python: Option<Regex>,
    python_files: &'a BTreeMap<String, String>,
}

/// A text in a file that may mean a moved one.
struct Mention {
    file: String,
    line: u32,
    column: u32,
    text: String,
    why: Why,
}

enum Why {
    Reason(String),
    /// The resolver has to say whether it is one.
    MaybeModule,
    /// An import name in a text. If it is shared, the resolver has to say what it
    /// means there.
    ImportName {
        is_shared: bool,
    },
    /// The start of a module that is put together at run time.
    MaybeStart,
}

fn regex(text: &str) -> Regex {
    Regex::new(text).expect("a valid pattern")
}

impl Mentions<'_> {
    pub(super) fn find(&self) -> Result<Vec<LeftAlone>, Problem> {
        let files = files::list(self.config, None)?;
        let packages = self.ask.texts(
            "SELECT path FROM files WHERE '/' || path GLOB '*/package.json'
             OR '/' || path GLOB '*/deno.json' OR '/' || path GLOB '*/deno.jsonc'",
            [],
        );
        let (stem, _) = split_ending(&self.plan.from);
        let name = name_of(stem);
        let import_names = self.import_names();
        let search = Search {
            root: self.root,
            plan: self.plan,
            packages: packages.iter().map(|path| folder_of(path).to_owned()).collect(),
            stem,
            name,
            in_quotes: regex(&format!(
                r#"["'`]([^"'`\s]*/{}(?:[./?][^"'`\s]*)?)["'`]"#,
                regex::escape(name)
            )),
            shared: self.shared_among(&import_names),
            import_names: any_of(import_names.iter()),
            python: any_of(self.python.keys()),
            python_files: self.python,
        };
        let found: Vec<Mention> = files
            .par_iter()
            .filter(|path| !is_written_by_a_tool(path))
            .map_init(Vec::new, |bytes, path| search.look_into(path, bytes))
            .flatten()
            .collect();
        let mut left = Vec::new();
        for Mention { file, line, column, text, why } in found {
            if self.known.contains(&(file.clone(), line, column)) {
                continue;
            }
            let reason = match why {
                Why::Reason(reason) => reason,
                Why::MaybeModule => match self.module_named(&file, &text) {
                    Some(path) => format!("it names {path}"),
                    None => continue,
                },
                Why::ImportName { is_shared } => {
                    match self.named_in_text(&file, &text, is_shared) {
                        Some(path) => format!("it names {path}"),
                        None => continue,
                    }
                }
                Why::MaybeStart if self.may_start(&file, &text) => self.may_load(),
                Why::MaybeStart => continue,
            };
            let file_path = self.plan.place_of(&file).to_owned();
            left.push(LeftAlone { file_path, line_start: line, text, reason });
        }
        Ok(left)
    }

    /// The moved file that an alias or a package leads to, unless it still does.
    fn module_named(&self, file: &str, text: &str) -> Option<String> {
        let path = self.before.resolve(file, text, ImportKind::Import)?;
        let led = self.after.resolve(self.plan.place_of(file), text, ImportKind::Import);
        let is_lost = self.plan.moves(&path) && led.as_deref() != Some(self.plan.place_of(&path));
        is_lost.then_some(path)
    }

    /// The moved file or folder that an import name in a text means.
    fn named_in_text(&self, file: &str, text: &str, is_shared: bool) -> Option<String> {
        if self.before.resolve(file, text, ImportKind::Import).is_some() {
            return self.module_named(file, text);
        }
        (!is_shared).then(|| self.plan.from.clone())
    }

    /// What imports called the moved file, or the moved folder: `@app/lib` if
    /// `@app/lib/a` led to a file in it.
    fn import_names(&self) -> BTreeSet<String> {
        let name_of_folder = |name: &str, path: &str| {
            let below = path.strip_prefix(&*self.plan.from)?.strip_prefix('/')?;
            let cut = |end: &str| name.strip_suffix(end)?.strip_suffix('/').map(str::to_owned);
            cut(below).or_else(|| cut(below.strip_suffix("/index")?))
        };
        let names = self.lost.iter().map(|(name, path)| {
            let (name, path) = (split_ending(name).0, split_ending(path).0);
            name_of_folder(name, path).unwrap_or_else(|| name.to_owned())
        });
        // Without a slash, it can be any word.
        names.filter(|name| name.contains('/')).collect()
    }

    /// Two packages can each have an `@/lib/a`.
    fn shared_among(&self, names: &BTreeSet<String>) -> FxHashSet<String> {
        if names.is_empty() {
            return FxHashSet::default();
        }
        let others = self.ask.list(
            "SELECT DISTINCT source, resolved_path FROM imports
             WHERE resolved_path IS NOT NULL AND kind <> 'given' AND source NOT LIKE '.%'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        );
        let mut shared = FxHashSet::default();
        for (source, _) in others.iter().filter(|(_, path)| !self.plan.moves(path)) {
            let folders = source.match_indices('/').map(|(slash, _)| &source[..slash]);
            let folders = folders.filter(|_| self.plan.is_folder);
            let named =
                folders.chain([split_ending(source).0]).filter(|name| names.contains(*name));
            shared.extend(named.map(str::to_owned));
        }
        shared
    }

    fn may_load(&self) -> String {
        format!("it may load {} by a path that is put together", self.plan.from)
    }

    /// Whether an alias and the end of a moved path lead to it.
    fn may_start(&self, file: &str, start: &str) -> bool {
        let Some(moved) = self.plan.files.first() else { return false };
        let (stem, _) = split_ending(&moved.from);
        let ends = stem.match_indices('/').map(|(slash, _)| &stem[slash + 1..]);
        ends.chain([stem]).any(|end| {
            let path = self.before.resolve(file, &format!("{start}{end}"), ImportKind::Import);
            path.as_deref() == Some(&moved.from)
        })
    }
}

impl Search<'_> {
    fn look_into(&self, path: &str, bytes: &mut Vec<u8>) -> Vec<Mention> {
        match files::read(self.root, path, BIGGEST, bytes) {
            Ok(()) => {}
            Err(Unread::Missing) => return self.look_at_link(path).into_iter().collect(),
            Err(_) => return Vec::new(),
        }
        let text = String::from_utf8_lossy(bytes);
        let mut found = Found { file: path, text: &text, lines: None, places: Vec::new() };
        if text.contains(self.name) {
            self.find_paths(&mut found);
        }
        if is_text(path) {
            self.find_import_names(&mut found);
            self.find_python_names(&mut found);
        }
        if is_code(path) {
            self.find_modules(&mut found);
        }
        if is_config(path) {
            self.find_patterns(&mut found);
            self.find_folders(&mut found);
        }
        if self.plan.moves(path) {
            self.find_own_ways(&mut found);
        }
        found.finish()
    }

    /// A link that leads somewhere, and nowhere after the move.
    fn look_at_link(&self, path: &str) -> Option<Mention> {
        let link = self.root.join(path);
        let target = link.read_link().ok()?;
        let real = dunce::canonicalize(&link).ok()?;
        let planned = Arc::new(self.plan.planned(self.root));
        let place = self.root.join(self.plan.place_of(path));
        if planned.look(|| codemap_disk::exists(&place)) {
            return None;
        }
        let real = paths::below(self.root, &real).unwrap_or_else(|| real.display().to_string());
        Some(Mention {
            file: path.to_owned(),
            line: 1,
            column: 0,
            text: target.to_string_lossy().into_owned(),
            why: Why::Reason(format!("a link that leads to {real} today, and nowhere then")),
        })
    }

    fn package_of<'p>(&self, path: &'p str) -> &'p str {
        codemap_modules::load_patterns::package_of(path, |folder| self.packages.contains(folder))
    }

    fn find_paths(&self, found: &mut Found) {
        let text = found.text;
        for (at, _) in text.match_indices(self.name) {
            let end_of_name = at + self.name.len();
            let special = |c: char| "()[]".contains(c) && self.stem.contains(c);
            let start = text[..at].rfind(|c| !(is_in_path(c) || c == '/' || special(c)));
            let start = start.map_or(0, |before| text.ceil_char_boundary(before + 1));
            // `(src/a.ts` begins behind the bracket, `(group)/a.ts` with it.
            let brackets = text[start..at].bytes().take_while(|c| b"([".contains(c)).count();
            let found_at = (start..=start + brackets).find_map(|start| {
                Some((start, self.means(found.file, &text[start..end_of_name])?))
            });
            let Some((start, is_built)) = found_at else { continue };
            let Some(end) = self.end_of_path(found.file, text, start, end_of_name) else {
                continue;
            };
            let source = &self.plan.from;
            let reason = if is_built {
                format!("it names what a build makes of {source}")
            } else {
                format!("it names {source}")
            };
            found.add(start, end, Why::Reason(reason));
        }
    }

    /// Whether a path in `file` leads to the moved one, from its folder, from the
    /// package or from the project. `true` for what a build makes of it.
    fn means(&self, file: &str, path: &str) -> Option<bool> {
        let package = self.package_of(file);
        let leads_there = |base: &str, path: &str| join(base, path) == self.stem;
        let from_top = path.strip_prefix('/');
        if from_top.is_none() && leads_there(folder_of(file), path) {
            return Some(false);
        }
        if path.starts_with("../") {
            return None;
        }
        let path = from_top.unwrap_or(path);
        if leads_there(package, path) || leads_there(".", path) {
            return Some(false);
        }
        let (first, rest) = path.strip_prefix("./").unwrap_or(path).split_once('/')?;
        let is_built = !is_code(file)
            && BUILT.contains(&first)
            && (leads_there(package, rest) || leads_there(package, &format!("src/{rest}")));
        is_built.then_some(true)
    }

    /// Nothing if it goes on to another file, or is only a word.
    fn end_of_path(&self, file: &str, text: &str, start: usize, end: usize) -> Option<usize> {
        let rest = &text[end..];
        let (end, has_ending) = if self.plan.is_folder {
            (end + length_below(rest), false)
        } else {
            let mut endings = written_endings(&self.plan.from).into_iter();
            let ending = endings.find(|ending| rest.strip_prefix(ending).is_some_and(is_end));
            let is_whole = split_ending(&self.plan.from).1.is_empty();
            (end + ending.map_or(0, str::len), ending.is_some() || is_whole)
        };
        if !is_end(&text[end..]) {
            return None;
        }
        let is_quote = |c| matches!(c, '"' | '\'' | '`');
        let is_quoted = text[..start].ends_with(is_quote) && text[end..].starts_with(is_quote);
        let has_slash = text[start..end].contains('/');
        let is_path = match (is_text(file), self.plan.is_folder) {
            (false, false) => is_quoted && (has_slash || has_ending) || has_slash && has_ending,
            (false, true) => is_quoted && has_slash,
            (true, false) => has_slash || has_ending,
            (true, true) => has_slash || is_quoted && is_config(file),
        };
        is_path.then_some(end)
    }

    /// `import { a } from "@app/lib/a"` in the code of a guide.
    fn find_import_names(&self, found: &mut Found) {
        let Some(names) = &self.import_names else { return };
        let text = found.text;
        for name in names.find_iter(text) {
            if text[..name.start()].ends_with(|c| is_in_path(c) || c == '/') {
                continue;
            }
            let rest = &text[name.end()..];
            let length = if self.plan.is_folder {
                length_below(rest)
            } else {
                let mut endings = written_endings(&self.plan.from).into_iter();
                let ending = endings.find(|ending| rest.strip_prefix(ending).is_some_and(is_end));
                ending.map_or(0, str::len)
            };
            if is_end(&rest[length..]) {
                let is_shared = self.shared.contains(name.as_str());
                found.add(name.start(), name.end() + length, Why::ImportName { is_shared });
            }
        }
    }

    /// `patch("app.tools.run")`, and `app.tools:main` in a config. In code, only
    /// texts count: `app.tools` can be a part of any object there.
    fn find_python_names(&self, found: &mut Found) {
        let Some(names) = &self.python else { return };
        let text = found.text;
        let is_code = codemap_python::is_python(found.file, "");
        for name in names.find_iter(text) {
            let before = &text[..name.start()];
            // Sphinx shows only the end of `~app.words.told`.
            let before =
                if before.ends_with("`~") { Some('`') } else { before.chars().next_back() };
            let is_start = if is_code {
                matches!(before, Some('"' | '\'' | '`'))
            } else {
                !before.is_some_and(|c| is_in_path(c) || c == '/')
            };
            let rest = &text[name.end()..];
            let is_whole = rest.starts_with('.') && !rest.starts_with(".py")
                || !rest.starts_with(|c| is_in_path(c) || c == '/');
            if is_start && is_whole {
                let path = &self.python_files[name.as_str()];
                found.add(name.start(), name.end(), Why::Reason(format!("it names {path}")));
            }
        }
    }

    /// `load("@/pages/a")`, and starts such as `` `./pages/${name}` ``.
    fn find_modules(&self, found: &mut Found) {
        static START: LazyLock<Regex> = LazyLock::new(|| {
            regex(r#"`([^`$\s]*/)[^`$\s/]*\$\{|["']([^"'\s]*/)[^"'\s/]*["']\s*\+"#)
        });
        static LOADS: LazyLock<Regex> = LazyLock::new(|| {
            regex(r"\b(?:import|require|resolve|\w*[mM]ock\w*)\(\s*(?:/\*[^*]*\*/\s*)?$")
        });
        let text = found.text;
        if text.contains(self.name) {
            for named in self.in_quotes.captures_iter(text) {
                let named = named.get(1).expect("the path");
                if !named.as_str().starts_with('.') {
                    found.add(named.start(), named.end(), Why::MaybeModule);
                }
            }
        }
        let place = self.plan.place_of(found.file);
        for start in START.captures_iter(text) {
            let whole = start.get(0).expect("the whole match");
            let Some(start) = start.get(1).or_else(|| start.get(2)) else { continue };
            let path = start.as_str();
            let end = whole.end();
            if !(path.starts_with("./") || path.starts_with("../")) {
                if LOADS.is_match(&text[..whole.start()]) {
                    found.add(start.start(), start.end(), Why::MaybeStart);
                }
                continue;
            }
            let reached = join(folder_of(found.file), path);
            let from = &*self.plan.from;
            let is_reached = from.starts_with(&reached)
                || reached == "./"
                || self.plan.is_folder && reached.starts_with(&format!("{from}/"));
            let reason = if place != found.file
                && self.plan.place_of_any(&reached) != join(folder_of(place), path)
            {
                "it starts from the folder of this file".to_owned()
            } else if is_reached && !self.plan.moves(found.file) {
                format!("it may load {from} by a path that is put together")
            } else {
                continue;
            };
            found.add(start.start(), end, Why::Reason(reason));
        }
    }

    /// Patterns that have a file today and not after the move.
    fn find_patterns(&self, found: &mut Found) {
        static PATTERN: LazyLock<Regex> =
            LazyLock::new(|| regex(r#"[^\s"'`,;:()|]*\*[^\s"'`,;:()|]*"#));
        // They say what an import can be called, and the imports are corrected.
        let names = match name_of(found.file) {
            "package.json" => object_of(found.text, "imports"),
            name if name.contains("tsconfig") || name.contains("jsconfig") => {
                object_of(found.text, "paths")
            }
            _ => None,
        };
        for pattern in PATTERN.find_iter(found.text) {
            if names.as_ref().is_some_and(|names| names.contains(&pattern.start())) {
                continue;
            }
            let glob = pattern.as_str().trim_start_matches(['!', '^']);
            let glob = glob.strip_prefix("<rootDir>").unwrap_or(glob);
            let glob = glob.strip_prefix("./").or_else(|| glob.strip_prefix('/')).unwrap_or(glob);
            if !glob.contains('/') || glob.starts_with("*/") || glob.starts_with("//") {
                continue;
            }
            let place = self.plan.place_of(found.file);
            for (base, new_base) in [(folder_of(found.file), folder_of(place)), (".", ".")] {
                let globs = Globs::new(&[join(base, glob)], &[]);
                let new_globs = Globs::new(&[join(new_base, glob)], &[]);
                let loses =
                    |file: &&MovedFile| globs.takes(&file.from) && !new_globs.takes(&file.to);
                if let Some(file) = self.plan.files.iter().find(loses) {
                    let reason =
                        format!("this pattern has {} today, and not {}", file.from, file.to);
                    found.add(pattern.start(), pattern.end(), Why::Reason(reason));
                    break;
                }
            }
        }
    }

    /// `"include": ["src"]`
    fn find_folders(&self, found: &mut Found) {
        let from = &*self.plan.from;
        for (slash, _) in from.match_indices('/') {
            let folder = &from[..slash];
            if paths::is_below(folder, &self.plan.to) {
                continue;
            }
            let written = way(folder_of(found.file), folder);
            for start in ["", "./", "/"] {
                for end in ["", "/"] {
                    let quoted = format!("\"{start}{written}{end}\"");
                    for (at, _) in found.text.match_indices(&*quoted) {
                        let reason =
                            format!("{from} is in this folder today, and {} isn't", self.plan.to);
                        found.add(at + 1, at + quoted.len() - 1, Why::Reason(reason));
                    }
                }
            }
        }
    }

    /// What a moved file finds from its own folder.
    fn find_own_ways(&self, found: &mut Found) {
        static WAY: LazyLock<Regex> =
            LazyLock::new(|| regex(r#"["'`(=]\s*(\.\.?/[^"'`()\s$*{}]+)"#));
        static HERE: LazyLock<Regex> = LazyLock::new(|| {
            regex(
                r"\b__(?:dirname|filename)\b|\bimport\.meta\.(?:dirname|filename|url|dir|file|path)\b",
            )
        });
        static KNOWN_URL: LazyLock<Regex> =
            LazyLock::new(|| regex(r#"\bnew URL\(\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`$\n]*`)\s*,\s*$"#));
        let (file, text) = (found.file, found.text);
        let place = self.plan.place_of(file);
        if folder_of(file) == folder_of(place) {
            return;
        }
        for way in WAY.captures_iter(text) {
            let way = way.get(1).expect("the path");
            let path = way.as_str().split(['?', '#']).next().unwrap_or_default();
            let target = join(folder_of(file), path);
            let target = target.trim_end_matches('/');
            let is_there = !target.starts_with("..") && self.root.join(target).exists();
            let stays = self.plan.place_of_any(target)
                == join(folder_of(place), path).trim_end_matches('/');
            if is_there && !stays {
                let reason = format!("it leads to {target} from the old place");
                found.add(way.start(), way.end(), Why::Reason(reason));
            }
        }
        if is_code(file) {
            for here in HERE.find_iter(text) {
                if !KNOWN_URL.is_match(&text[..here.start()]) {
                    let reason = "it says where this file is".to_owned();
                    found.add(here.start(), here.end(), Why::Reason(reason));
                }
            }
        }
    }
}

/// The places in one file.
struct Found<'a> {
    file: &'a str,
    text: &'a str,
    lines: Option<Lines>,
    places: Vec<(usize, usize, Why)>,
}

impl Found<'_> {
    fn add(&mut self, start: usize, end: usize, why: Why) {
        self.places.push((start, end, why));
    }

    /// Two ways to find the same text make one mention.
    fn finish(mut self) -> Vec<Mention> {
        if self.places.is_empty() {
            return Vec::new();
        }
        let lines = self.lines.take().unwrap_or_else(|| Lines::of(self.text));
        self.places.sort_by_key(|(start, end, why)| {
            (*start, !matches!(why, Why::Reason(_)), std::cmp::Reverse(*end))
        });
        self.places.dedup_by_key(|(start, ..)| *start);
        let to_mention = |(start, end, why)| {
            let place = lines.position(count(start));
            let text = self.text[start..end].to_owned();
            Mention {
                file: self.file.to_owned(),
                line: place.line,
                column: place.column,
                text,
                why,
            }
        };
        self.places.into_iter().map(to_mention).collect()
    }
}

/// The longest one counts where several begin.
fn any_of<'n>(names: impl Iterator<Item = &'n String>) -> Option<Regex> {
    let mut names: Vec<String> = names.map(|name| regex::escape(name)).collect();
    names.sort_by_key(|name| Reverse(name.len()));
    (!names.is_empty()).then(|| regex(&names.join("|")))
}

/// The rest of a path behind the name of a folder: `/a.ts` or `/**`.
fn length_below(rest: &str) -> usize {
    if !rest.starts_with('/') {
        return 0;
    }
    let end = rest.find(|c| !(is_in_path(c) || matches!(c, '/' | '*')));
    // The dot at the end of a sentence.
    rest[..end.unwrap_or(rest.len())].trim_end_matches('.').len()
}

/// `../lib/a` from `src` to `lib/a`.
fn way(folder: &str, path: &str) -> String {
    let folder = if folder == "." { "" } else { folder };
    paths::way(Path::new(folder), Path::new(path))
}

/// Where the value of a key in JSON is, if it is an object.
fn object_of(text: &str, key: &str) -> Option<Range<usize>> {
    let quoted = format!("\"{key}\"");
    let behind = text.find(&quoted)? + quoted.len();
    let start = behind + text[behind..].find('{')?;
    if js::trim(&text[behind..start]) != ":" {
        return None;
    }
    let mut depth = 0;
    let end = text[start..].bytes().position(|byte| {
        match byte {
            b'{' => depth += 1,
            b'}' => depth -= 1,
            _ => {}
        }
        depth == 0
    });
    Some(start..end.map_or(text.len(), |end| start + end))
}

fn is_in_path(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '@' | '~' | '$' | '#')
}

/// `src/a.ts.` at the end of a sentence ends before the dot, and `src/a.ts#L12`
/// before the line.
fn is_end(rest: &str) -> bool {
    let rest = rest.strip_prefix('.').unwrap_or(rest);
    !rest.starts_with(|c| is_in_path(c) && c != '#' || c == '/')
}

/// A file with words in it. In MDX, they stand between the code.
pub(super) fn is_text(path: &str) -> bool {
    !is_code(path) || name_of(path).rsplit_once('.').is_some_and(|(_, ending)| ending == "mdx")
}

pub(super) fn is_code(path: &str) -> bool {
    !split_ending(path).1.is_empty() || has_script_parts(path)
}

/// Where patterns choose files.
fn is_config(path: &str) -> bool {
    let name = name_of(path);
    let ending = name.rsplit_once('.').map_or("", |(_, ending)| ending);
    matches!(ending, "json" | "jsonc" | "json5" | "yaml" | "yml" | "toml")
        || matches!(name, "CODEOWNERS" | ".npmignore" | ".prettierignore" | ".eslintignore")
        || name.contains(".config.")
        || name.contains(".workspace.")
}

/// It names files that a run of the tool names again, or a history.
pub(super) fn is_written_by_a_tool(path: &str) -> bool {
    let name = name_of(path);
    matches!(name, "package-lock.json" | "pnpm-lock.yaml" | "npm-shrinkwrap.json")
        || name.to_ascii_uppercase().starts_with("CHANGELOG")
        || matches!(name.rsplit_once('.'), Some((_, "lock" | "map" | "snap" | "tsbuildinfo")))
}
