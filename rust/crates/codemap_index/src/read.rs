//! Reads one file and what it holds.

use std::env;
use std::fs::{self, File, Metadata};
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

use codemap_css::Stylesheet;
use codemap_db::rows::{Cell, Rows, Table};
use codemap_js::{Allocator, CloneTokens, FileRows, ParseErrorRow, ScriptRows};
use codemap_text::{hash, markers, suppressions};

use crate::now;
use crate::pool::Work;
use crate::rows::{add_markers, add_script, add_script_parts, add_stylesheet, add_suppressions};

/// The longest text that JavaScript can hold.
const MAX_LENGTH: u64 = 0x1fff_ffe8;
/// The parser goes one call deeper with each bracket, and the stack of a
/// thread is good for a few more than this.
const MAX_DEPTH: usize = 4000;

pub(crate) struct Content {
    pub(crate) rows: Rows,
    /// The hash of the content, and what it is made of, for finding copied code.
    pub(crate) clone_tokens: Option<(String, CloneTokens)>,
    /// Why the rows may not be all there is.
    pub(crate) failure: Option<String>,
    pub(crate) took: Duration,
}

/// What happened to a file before.
#[derive(Clone, Copy)]
pub(crate) enum Attempt<'a> {
    First,
    Crashed(&'a str),
    TimedOut(&'a str),
}

enum Parsed<'a> {
    Text,
    Stylesheet(Stylesheet),
    Script(Box<FileRows<'a>>, Option<CloneTokens>),
    Parts(ScriptRows<'a>),
    /// The parser didn't come to an end.
    Failed(String),
}

#[derive(Debug)]
pub(crate) struct Unreadable {
    /// Nothing if the file is gone, or isn't a file any more.
    pub(crate) reason: Option<String>,
}

pub(crate) struct Files {
    pub(crate) root: PathBuf,
    pub(crate) paths: Vec<String>,
    pub(crate) wants_clone_tokens: bool,
}

impl Work for Files {
    type Output = Result<Content, Unreadable>;

    fn time_limit(&self, index: usize) -> Duration {
        if let Some(limit) = positive_number("CODEMAP_PARSE_TIMEOUT_MS") {
            return Duration::from_millis(limit);
        }
        time_limit(&self.root.join(&self.paths[index]))
    }

    fn read(&self, index: usize) -> Self::Output {
        read(&self.root, &self.paths[index], Attempt::First, self.wants_clone_tokens)
    }
}

pub(crate) fn time_limit(file: &Path) -> Duration {
    let size = fs::metadata(file).map_or(0, |found| found.len());
    Duration::from_millis((10_000 + size / 50_000).min(30_000))
}

/// A whole number from 1 on.
pub(crate) fn positive_number(variable: &str) -> Option<u64> {
    let value = env::var(variable).ok()?;
    let is_number = value.bytes().all(|byte| byte.is_ascii_digit());
    value.parse().ok().filter(|number| is_number && *number > 0)
}

pub(crate) fn is_stylesheet(path: &str) -> bool {
    language_of(path) == "css"
}

pub(crate) fn read(
    root: &Path,
    path: &str,
    attempt: Attempt,
    wants_clone_tokens: bool,
) -> Result<Content, Unreadable> {
    let (source, found) = read_text(&root.join(path)).map_err(|error| Unreadable::from(&error))?;
    let started = Instant::now();
    let language = language_of(path);
    let arena = Allocator::new();
    let parsed = match attempt {
        Attempt::First => parse(&arena, &source, path, language, wants_clone_tokens),
        Attempt::Crashed(failure) | Attempt::TimedOut(failure) => {
            Parsed::Failed(failure.to_owned())
        }
    };
    // The TypeScript version doesn't read such a file again.
    let is_given_up = matches!(attempt, Attempt::TimedOut(_)) && language != "css";
    let has_side_effects = matches!(&parsed, Parsed::Script(file, _) if file.has_side_effects);

    let content_hash = if is_given_up { String::new() } else { hash(&source) };
    let mut rows = Rows::default();
    let place = rows.text(path);
    rows.table(Table::Files, [()], |row, ()| {
        let lines = codemap_text::count(source.split('\n').count());
        row.add(&[
            &place,
            &content_hash,
            &i64::try_from(found.len()).unwrap_or(i64::MAX),
            &if is_given_up { 0 } else { lines },
            &Cell::Fixed(if is_given_up { "text" } else { language }),
            &modified(&found),
            &now(),
            &has_side_effects,
        ]);
    });
    let failure = add_errors(&mut rows, place, &parsed);
    match &parsed {
        Parsed::Text | Parsed::Failed(_) => {}
        Parsed::Stylesheet(sheet) => add_stylesheet(&mut rows, place, sheet),
        Parsed::Script(file, _) => add_script(&mut rows, place, file),
        Parsed::Parts(parts) => add_script_parts(&mut rows, place, parts),
    }
    if !is_given_up && !is_only_read_for_package_names(path, language) {
        add_markers(&mut rows, place, &markers(&source));
        add_suppressions(&mut rows, place, &suppressions(&source));
    }
    let clone_tokens = match parsed {
        Parsed::Script(_, Some(tokens)) => Some((content_hash, tokens)),
        _ => None,
    };
    Ok(Content { rows, clone_tokens, failure, took: started.elapsed() })
}

fn parse<'a>(
    arena: &'a Allocator,
    source: &'a str,
    path: &'a str,
    language: &'static str,
    wants_clone_tokens: bool,
) -> Parsed<'a> {
    match language {
        "css" if is_too_deep(source) => {
            Parsed::Failed("the CSS parser crashed on this file".to_owned())
        }
        "css" => Parsed::Stylesheet(codemap_css::extract(source, path)),
        _ if is_script(language) => {
            let (file, tokens) = if wants_clone_tokens {
                let (file, tokens) = codemap_js::extract_with_clone_tokens(arena, source, path);
                (file, Some(tokens))
            } else {
                (codemap_js::extract(arena, source, path), None)
            };
            Parsed::Script(file.into(), tokens)
        }
        _ => codemap_js::extract_script_parts(arena, source, path)
            .map_or(Parsed::Text, Parsed::Parts),
    }
}

/// Gives the text for the first error.
fn add_errors(rows: &mut Rows, path: Cell, parsed: &Parsed) -> Option<String> {
    let errors: &[ParseErrorRow] = match parsed {
        Parsed::Text | Parsed::Stylesheet(_) => &[],
        Parsed::Script(file, _) => &file.parse_errors,
        Parsed::Parts(parts) => &parts.parse_errors,
        Parsed::Failed(failure) => {
            let message = format!("parser threw: {failure}");
            rows.table(Table::ParseErrors, [()], |row, ()| {
                row.add(&[&path, &0_u32, &0_u32, &message]);
            });
            return Some(message);
        }
    };
    rows.table(Table::ParseErrors, errors, |row, error| {
        row.add(&[&path, &error.line, &error.column, &error.message]);
    });
    errors.first().map(|error| format!("syntax error: {}", error.message))
}

pub(crate) fn read_text(path: &Path) -> io::Result<(String, Metadata)> {
    let mut file = File::open(path)?;
    let found = file.metadata()?;
    if found.is_dir() {
        return Err(ErrorKind::IsADirectory.into());
    }
    if found.len() > MAX_LENGTH {
        return Err(io::Error::other("Cannot create a string longer than 0x1fffffe8 characters"));
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let text = String::from_utf8(bytes)
        .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned());
    Ok((text, found))
}

/// As `Math.floor(stat.mtimeMs)`, with the rounding of its fractions.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::suboptimal_flops,
    reason = "as in Node"
)]
pub(crate) fn modified(found: &Metadata) -> i64 {
    let Ok(modified) = found.modified() else { return 0 };
    let (seconds, nanoseconds) = match modified.duration_since(UNIX_EPOCH) {
        Ok(after) => (after.as_secs() as f64, after.subsec_nanos()),
        Err(before) => since_floor(before.duration()),
    };
    (seconds * 1000.0 + f64::from(nanoseconds) / 1e6).floor() as i64
}

/// A time before 1970 is stored as full seconds below it, and a fraction above.
#[expect(clippy::cast_precision_loss, reason = "as in Node")]
fn since_floor(before: Duration) -> (f64, u32) {
    match before.subsec_nanos() {
        0 => (-(before.as_secs() as f64), 0),
        rest => (-(before.as_secs() as f64) - 1.0, 1_000_000_000 - rest),
    }
}

/// Whether the ending says how to read a file. Others are read as text.
pub fn is_known_extension(path: &str) -> bool {
    language_of(path) != "text"
}

pub(crate) fn language_of(path: &str) -> &'static str {
    let extension = Path::new(path).extension().unwrap_or_default().to_string_lossy();
    match &*extension.to_lowercase() {
        "ts" => "ts",
        "tsx" => "tsx",
        "mts" => "mts",
        "cts" => "cts",
        "js" => "js",
        "jsx" => "jsx",
        "mjs" => "mjs",
        "cjs" => "cjs",
        "css" => "css",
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
        "json" => "json",
        "sh" => "sh",
        _ => "text",
    }
}

/// Such files are in the index because they can name a package, not for notes.
fn is_only_read_for_package_names(path: &str, language: &str) -> bool {
    if language != "text" {
        return matches!(language, "toml" | "prisma");
    }
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    (name.starts_with('.') && name.ends_with("rc"))
        || name.starts_with("dockerfile")
        || matches!(&*name, "makefile" | "pre-commit" | "pre-push" | "commit-msg")
}

pub(crate) fn is_script(language: &str) -> bool {
    matches!(language, "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs")
}

/// Whether the CSS parser would need more stack than there is. Brackets in texts
/// and comments count too: too many are better than too few.
pub(crate) fn is_too_deep(source: &str) -> bool {
    let mut depth = 0_usize;
    let mut deepest = 0;
    for byte in source.bytes() {
        match byte {
            b'(' | b'[' | b'{' => {
                depth += 1;
                deepest = deepest.max(depth);
            }
            b')' | b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    deepest > MAX_DEPTH
}

impl From<&io::Error> for Unreadable {
    fn from(error: &io::Error) -> Self {
        let reason = match error.kind() {
            ErrorKind::NotFound | ErrorKind::NotADirectory | ErrorKind::IsADirectory => None,
            // The words of Node
            ErrorKind::PermissionDenied => Some("permission denied".to_owned()),
            ErrorKind::ResourceBusy => Some("resource busy or locked".to_owned()),
            _ => Some(error.to_string()),
        };
        Self { reason }
    }
}

#[cfg(test)]
mod tests {
    use std::time::SystemTime;

    use super::*;

    #[test]
    fn times_are_rounded_like_in_node() {
        let time = |seconds: i64, nanoseconds: u32| {
            let file = tempfile::tempfile().unwrap();
            let offset = Duration::from_secs(seconds.unsigned_abs());
            let whole: SystemTime =
                if seconds < 0 { UNIX_EPOCH - offset } else { UNIX_EPOCH + offset };
            file.set_modified(whole + Duration::from_nanos(nanoseconds.into())).unwrap();
            modified(&file.metadata().unwrap())
        };
        assert_eq!(time(1_798_623_227, 816_999_000), 1_798_623_227_816);
        // Too close to the next millisecond for a number in JavaScript.
        assert_eq!(time(1_798_623_227, 816_999_999), 1_798_623_227_817);
        assert_eq!(time(-2, 500_000_000), -1500);
    }
}
