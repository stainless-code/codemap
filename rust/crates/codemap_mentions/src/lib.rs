//! Files that no import leads to, and the texts that name them: a path in a
//! config, a command in a script, a pattern that loads a whole folder.

mod commands;
mod comments;
mod configs;
mod dotted;
mod folders;
mod go_builds;
mod go_marks;
mod includes;
mod looked_for;
mod may_be;
mod members;
mod names;
mod patterns;
mod publishing;
mod scan;
mod script_names;
mod strings;
mod unwritten;
mod words;

use std::sync::Arc;

use codemap_project::config::DEFAULT_EXCLUDE;
use codemap_project::{Config, Refusal, paths};
use codemap_search::files;
use rayon::prelude::*;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use comments::Comments;
pub use configs::find_configs;
pub use dotted::{NameMention, find_name_mentions};
pub use go_builds::note_about_builds;
pub use go_marks::{GoMark, Marked, find_go_marks};
pub use looked_for::{LookedFor, find_looked_for};
pub use members::{find_in_templates, find_methods_by_name};
use names::Names;
pub use publishing::{Publishing, find_publishing};
pub use script_names::{ScriptName, Way, find_script_names};
pub use unwritten::find_unwritten;
pub use words::{WordMention, find_word_mentions};

/// A larger file was written by a tool.
const BIGGEST: u64 = 1_000_000;

/// One text that names one file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mention {
    /// A file of the view `unlinked_files`.
    pub path: String,
    pub named_in: String,
    pub line: u32,
    /// In a comment, in documentation or behind a command such as `eslint`,
    /// which run nothing.
    pub is_note: bool,
    /// Only the name in a string of code, which may load it or not.
    pub is_string: bool,
}

/// A name in a text, with the files that it can mean.
pub(crate) struct Place {
    /// The byte where it starts.
    at: usize,
    paths: Paths,
    is_string: bool,
}

impl Place {
    /// Something loads these files, or an import would.
    pub(crate) fn new(at: usize, paths: Paths) -> Self {
        Self { at, paths, is_string: false }
    }
}

/// Every use of one pattern shares its list.
pub(crate) type Paths = Arc<[String]>;

/// Reads all files of the project, also those that aren't in the index.
/// `unlinked` are the files that are looked for. `given` are all files that
/// there are, if Git can't list them.
pub fn find_mentions(
    db: &Connection,
    config: &Config,
    unlinked: Vec<String>,
    given: Option<&[String]>,
) -> Result<Vec<Mention>, Problem> {
    let names = Names::read(db, unlinked)?;
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let mut mentions =
        read_texts(config, given, |_| true, |text, path| mentions_in(text, path, &names))?;
    mentions.extend(names.imports_of_folders(db)?);
    Ok(mentions)
}

/// What `find` finds in the text of each file that `is_read`, in the order of the files.
fn read_texts<T: Send>(
    config: &Config,
    given: Option<&[String]>,
    is_read: impl Fn(&str) -> bool + Sync,
    find: impl Fn(&str, &str) -> Vec<T> + Sync,
) -> Result<Vec<T>, Refusal> {
    let own_folder = paths::in_project(&config.root, &config.state_dir.to_string_lossy()) + "/";
    let found: Vec<Vec<T>> = text_files(config, given)?
        .par_iter()
        .filter(|path| {
            is_read(path) && !is_record_of_a_tool(path) && !path.starts_with(&own_folder)
        })
        .map_init(Vec::new, |bytes, path| {
            files::read(&config.root, path, BIGGEST, bytes).ok()?;
            Some(find(&String::from_utf8_lossy(bytes), path))
        })
        .flatten()
        .collect();
    Ok(found.into_iter().flatten().collect())
}

/// Also those in folders that only this project excludes.
fn text_files(config: &Config, given: Option<&[String]>) -> Result<Vec<String>, Refusal> {
    let mut config = config.clone();
    config.exclude_dir_names.retain(|name| DEFAULT_EXCLUDE.contains(&&**name));
    files::list(&config, given)
}

fn mentions_in(text: &str, named_in: &str, names: &Names) -> Vec<Mention> {
    let mut places = scan::names(text, named_in, names);
    let has_commands = patterns::has_commands(named_in);
    let is_code = names::is_script(named_in);
    if is_code {
        for place in &mut places {
            place.is_string = strings::is_only_a_name(text, place.at, named_in);
        }
        places.extend(may_be::names(text, named_in, names));
        places.extend(folders::uses(text, named_in, names));
        places.extend(scan::names_with_variable(text, named_in, names));
        places.extend(patterns::uses(text, named_in, names));
    } else if is_config(named_in) {
        places.extend(folders::uses_in_config(text, named_in, names, has_commands));
        places.extend(may_be::indexes(text, named_in, names));
        if has_commands {
            places.extend(patterns::uses_in_config(text, named_in, names));
        }
    } else if has_commands {
        places.extend(patterns::uses_in_config(text, named_in, names));
    }
    if places.is_empty() {
        return Vec::new();
    }
    places.sort_by_key(|place| place.at);
    let mut comments = Comments::new(named_in, text);
    let mut lines = LineCounter { text, line: 1, start: 0 };
    let mut listed = FxHashSet::default();
    // A pattern can mean a thousand files, so its second use in a file isn't
    // listed again. A name is, because each place of it is one to look at.
    let mut seen = FxHashSet::default();
    let mut mentions = Vec::new();
    for Place { at, paths, is_string } in &places {
        let is_note =
            comments.has(*at) || has_commands && commands::only_looks(text, *at, named_in);
        if !seen.insert((is_note, is_string, Arc::as_ptr(paths))) {
            continue;
        }
        let line = lines.at(*at);
        for path in &**paths {
            if path != named_in && listed.insert((line, is_note, is_string, path)) {
                mentions.push(Mention {
                    path: path.clone(),
                    named_in: named_in.to_owned(),
                    line,
                    is_note,
                    is_string: *is_string,
                });
            }
        }
    }
    mentions
}

/// A tsconfig only says where code is, and the index follows its aliases.
fn is_config(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let is_of_typescript = name.contains("tsconfig") || name.starts_with("jsconfig");
    !is_of_typescript
        && [".json", ".jsonc", ".json5", ".toml", ".yml", ".yaml"]
            .iter()
            .any(|end| path.ends_with(end))
}

/// A source map or a list of known problems names every file.
fn is_record_of_a_tool(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((_, "map" | "snap" | "tsbuildinfo")) => true,
        Some((name, "json")) => name.contains("baseline") || name.contains("suppressions"),
        _ => false,
    }
}

/// Asked for places in their order.
struct LineCounter<'a> {
    text: &'a str,
    line: u32,
    start: usize,
}

impl LineCounter<'_> {
    fn at(&mut self, at: usize) -> u32 {
        while let Some(next) = self.text[self.start..].find('\n').map(|next| self.start + next)
            && next < at
        {
            self.start = next + 1;
            self.line += 1;
        }
        self.line
    }
}

#[derive(Debug)]
pub enum Problem {
    Index(rusqlite::Error),
    Project(Refusal),
}

impl From<rusqlite::Error> for Problem {
    fn from(error: rusqlite::Error) -> Self {
        Self::Index(error)
    }
}

impl From<Refusal> for Problem {
    fn from(refusal: Refusal) -> Self {
        Self::Project(refusal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all_in(text: &str, named_in: &str) -> Vec<Mention> {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE files (path);
             CREATE TABLE test_files (path);
             CREATE TABLE imports (file_path, source, resolved_path);
             CREATE TABLE exports (file_path, re_export_source, re_export_resolved_path);
             INSERT INTO files VALUES ('src/pages/a.ts'), ('src/pages/b.ts');",
        )
        .unwrap();
        let unlinked = vec!["src/pages/a.ts".to_owned(), "src/pages/b.ts".to_owned()];
        let names = Names::read(&db, unlinked).unwrap();
        mentions_in(text, named_in, &names)
    }

    fn lines_in(text: &str, named_in: &str) -> Vec<(String, u32)> {
        all_in(text, named_in).into_iter().map(|mention| (mention.path, mention.line)).collect()
    }

    #[test]
    fn lists_every_line_with_a_name() {
        let text = "a: node src/pages/a.ts\nb: node src/pages/a.ts\n";
        let a = |line| ("src/pages/a.ts".to_owned(), line);
        assert_eq!(lines_in(text, "ci.yml"), [a(1), a(2)]);
    }

    #[test]
    fn a_string_that_names_one_file_is_one_place() {
        for text in [
            "load(\"./pages/a.ts\");",
            "edit(join(root, \"src/pages/a.ts\"));",
            "edit(join(root, \"pages/a\"));",
        ] {
            assert_eq!(lines_in(text, "src/main.ts"), [("src/pages/a.ts".to_owned(), 1)], "{text}");
        }
    }

    fn used_in(package_json: &str) -> Vec<String> {
        let mut used = all_in(package_json, "package.json");
        used.retain(|mention| !mention.is_note);
        used.into_iter().map(|mention| mention.path).collect()
    }

    #[test]
    fn a_command_ends_with_its_script() {
        let text = r#"{"a":"node src/pages/a.ts","b":"tsc src/pages/b.ts --noEmit"}"#;
        assert_eq!(used_in(text), ["src/pages/a.ts"]);
    }

    #[test]
    fn nodemon_runs_what_stands_behind_its_options() {
        let text = "\"dev\": \"nodemon --watch 'src/pages/*.ts' -w src/pages/a.ts src/pages/b.ts\"";
        assert_eq!(used_in(text), ["src/pages/b.ts"]);
    }

    #[test]
    fn lists_the_files_of_a_pattern_once() {
        let text = "import.meta.glob('./pages/*.ts');\nimport.meta.glob('./pages/*.ts');\n";
        let line_1 = |path: &str| (path.to_owned(), 1);
        assert_eq!(
            lines_in(text, "src/main.ts"),
            [line_1("src/pages/a.ts"), line_1("src/pages/b.ts")]
        );
    }
}
