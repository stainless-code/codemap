//! `search`: every line that holds a text, and the function it is in.
//!
//! It reads the files as they are now, all at the same time on as many cores as
//! there are. The index only says which tests there are, and what is in a file
//! that didn't change.

mod choice;
mod format;
mod pattern;
mod section;

use std::borrow::Cow;
use std::ops::Range;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;

use codemap_db::rusqlite::{self, Connection};
use codemap_project::{Config, DiskSpelling, Refusal, git, is_bundled_text, paths};
use codemap_text::{count, js};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub use format::{Style, describe_gaps, to_text};

use crate::enclosing::{Enclosing, EnclosingSymbol};
use crate::files::{self, Problem, Wanted};
use pattern::{Clock, Pattern, TooSlow};

#[derive(Clone, Debug, Default)]
#[expect(clippy::struct_excessive_bools, reason = "each one is an option of the command")]
pub struct Request {
    /// A line with one of them is a hit.
    pub texts: Vec<String>,
    /// The texts are regular expressions of JavaScript, with the flag `u`.
    pub regex: bool,
    pub ignore_case: bool,
    pub whole_word: bool,
    /// A folder, a file or a pattern.
    pub in_path: Option<String>,
    pub only: Option<Section>,
    /// Lines before and after each hit.
    pub context: usize,
    pub limit: Limit,
    /// Instead of all files that Git knows.
    pub files: Option<Vec<String>>,
    /// Files of [`Section::Other`] aren't read, because a name in prose or in a report
    /// says little. And without a hit, nobody looks for it in any case.
    pub skips_other: bool,
    /// No file at `in_path` is no error.
    pub may_have_no_files: bool,
    /// Lines aren't cut, and the answer has [`Answer::hashes`].
    pub as_rows: bool,
    /// On a server, which has other questions to answer too.
    pub bounds: Option<Bounds>,
}

/// How far a search may go.
#[derive(Clone, Debug)]
pub struct Bounds {
    pub most: Most,
    /// Set when nobody waits for the answer any more.
    pub stop: Arc<AtomicBool>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Limit {
    /// All hits if there are few, a short choice of many.
    #[default]
    Choice,
    Most(usize),
    All,
}

/// How large an answer may be.
#[derive(Clone, Copy, Debug)]
pub struct Most {
    pub lines: usize,
    /// UTF-16 units, only with [`Request::as_rows`].
    pub units: Option<usize>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Section {
    Code,
    Tests,
    Other,
}

impl Section {
    pub const ALL: [Self; 3] = [Self::Code, Self::Tests, Self::Other];

    pub const fn name(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Tests => "tests",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "SearchAnswer")]
pub struct Answer {
    /// In the sections that were asked for.
    #[serde(flatten)]
    pub count: Count,
    pub shown: usize,
    pub sections: Vec<SectionCount>,
    pub hits: Vec<Hit>,
    /// Files with a syntax error.
    pub unparsed: Vec<String>,
    /// Path and hash of each file with hits that may have functions.
    #[serde(skip)]
    pub hashes: Vec<(String, String)>,
    pub languages_without_functions: Vec<String>,
    pub searched_files: usize,
    /// If there is no hit, but there would be one in another case.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub any_case: Option<Count>,
    pub left_out: LeftOut,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "SearchCount")]
pub struct Count {
    pub lines: usize,
    pub files: usize,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "SearchSection")]
pub struct SectionCount {
    pub section: Section,
    #[serde(flatten)]
    pub count: Count,
    pub not_shown: NotShown,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "SearchNotShown")]
pub struct NotShown {
    #[serde(flatten)]
    pub count: Count,
    pub folders: Vec<Folder>,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "SearchFolder")]
pub struct Folder {
    pub folder: String,
    #[serde(flatten)]
    pub count: Count,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "SearchHit")]
pub struct Hit {
    pub file_path: String,
    pub line_start: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cut: Option<Cut>,
    pub section: Section,
    pub symbol: Option<EnclosingSymbol>,
    /// A part that can't be read starts here, in the function or right next to it. So
    /// `symbol` may be wrong.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub syntax_error_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more_in_symbol: Option<MoreInSymbol>,
}

/// Which part of a long line `text` is.
#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
#[schemars(rename = "SearchCut")]
pub struct Cut {
    pub column_start: u32,
    pub line_length: u32,
}

#[derive(Debug, JsonSchema, Serialize)]
pub struct MoreInSymbol {
    pub lines: usize,
    pub first_lines: Vec<u32>,
}

/// What wasn't searched, and why.
#[derive(Clone, Debug, Default, JsonSchema, Serialize)]
#[schemars(rename = "SearchLeftOut")]
pub struct LeftOut {
    pub binary: usize,
    pub repositories: Vec<String>,
    /// Out of the project.
    pub links: Vec<String>,
    pub pipes: Vec<String>,
    /// These were searched, and have the text.
    pub generated: Vec<String>,
    pub too_big: Vec<String>,
    pub unreadable: Vec<String>,
    /// Only if the text has more than ASCII.
    pub not_utf8: Vec<String>,
    /// Where the regular expression took too long.
    pub too_slow: Vec<String>,
}

/// A file with hits.
#[derive(Clone, Debug)]
struct Found {
    path: String,
    lines: usize,
    section: Section,
}

/// The files alone have the answer too, so any problem with an index is like none.
pub fn open_index(config: &Config) -> Option<Connection> {
    if !config.database.exists() {
        return None;
    }
    let db = codemap_db::open_read_only(&config.database).ok()?;
    codemap_db::is_outdated(&db).is_ok_and(|is_outdated| !is_outdated).then_some(db)
}

/// Without an index, or with a damaged one, the files are parsed.
pub fn search(
    config: &Config,
    index: Option<&Connection>,
    request: &Request,
) -> Result<Answer, Refusal> {
    let pattern = Pattern::new(request)?;
    let tests = index.filter(|_| request.skips_other).map(indexed_tests);
    let tests = tests.and_then(Result::ok).unwrap_or_default();
    let is_wanted =
        |path: &str| !request.skips_other || Section::of(path, &tests) != Section::Other;
    let scan = scan(config, request, &pattern, &is_wanted)?;
    let index = index.filter(|_| !scan.found.is_empty());
    let mut answer = match choose_and_name(config, index, request, &scan, &pattern) {
        Err(Failure::Index(_)) => choose_and_name(config, None, request, &scan, &pattern),
        answer => answer,
    }
    .map_err(Refusal::from)?;
    answer.searched_files = scan.searched;
    if scan.found.is_empty() {
        answer.any_case = Some(scan.any_case).filter(|count| count.lines > 0);
    }
    answer.left_out = scan.left_out;
    Ok(answer)
}

enum Failure {
    /// The files still have the answer.
    Index(rusqlite::Error),
    Refusal(Refusal),
}

impl From<Refusal> for Failure {
    fn from(refusal: Refusal) -> Self {
        Self::Refusal(refusal)
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        Self::Index(error)
    }
}

impl From<Failure> for Refusal {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Refusal(refusal) => refusal,
            Failure::Index(error) => Self(error.to_string()),
        }
    }
}

/// What is known after all files were read once.
#[derive(Default)]
struct Scan {
    /// Paths and numbers of lines.
    found: Vec<(String, usize)>,
    searched: usize,
    any_case: Count,
    left_out: LeftOut,
}

/// What is known about one file.
struct Seen {
    lines: Result<usize, TooSlow>,
    /// Counted only until some file has a hit.
    any_case: usize,
    is_utf8: bool,
    is_generated: bool,
}

const MOST_BYTES: u64 = 20 * 1024 * 1024;
/// After that many files, the regular expression is to blame and not a file.
const MOST_SLOW_FILES: usize = 3;

struct Scanner<'a> {
    config: &'a Config,
    stop: Option<&'a AtomicBool>,
    pattern: &'a Pattern,
    /// The same in any case, for an answer without a hit.
    any_case: Option<Pattern>,
    has_hit: AtomicBool,
    slow_files: AtomicUsize,
}

type Looked = Vec<(String, Result<Seen, Problem>)>;

impl Scanner<'_> {
    fn look(&self, paths: Vec<String>) -> Looked {
        let look = |(bytes, link_free): &mut (Vec<u8>, paths::LinkFree), path: String| {
            let seen = if is_set(self.stop) {
                Err(Problem::Missing)
            } else {
                self.look_into(&path, bytes, link_free)
            };
            (path, seen)
        };
        paths.into_par_iter().map_init(Default::default, look).collect()
    }

    /// While Git still looks for new files, the tracked ones are searched.
    fn look_into_all(
        &self,
        wanted: &Wanted,
        is_wanted: &(dyn Fn(&str) -> bool + Sync),
    ) -> Result<Looked, Refusal> {
        let keep = |paths: Vec<String>| {
            paths.into_iter().filter(|path| wanted.has(path) && is_wanted(path)).collect()
        };
        let root = &self.config.root;
        thread::scope(|scope| {
            let new = scope.spawn(|| git::list_new_files(root));
            let Some(tracked) = git::list_tracked_files(root)? else {
                return Ok(self.look(keep(wanted.find())));
            };
            let mut looked = self.look(keep(tracked.into_iter().collect()));
            let new = new.join().expect("listing files doesn't panic")?.unwrap_or_default();
            looked.append(&mut self.look(keep(new.into_iter().collect())));
            Ok(looked)
        })
    }

    fn look_into(
        &self,
        path: &str,
        bytes: &mut Vec<u8>,
        link_free: &mut paths::LinkFree,
    ) -> Result<Seen, Problem> {
        if self.slow_files.load(Ordering::Relaxed) >= MOST_SLOW_FILES {
            return Err(Problem::Missing);
        }
        let root = &self.config.root;
        files::read(root, path, MOST_BYTES, bytes)?;
        let text = String::from_utf8_lossy(bytes);
        let is_utf8 = matches!(text, Cow::Borrowed(_));
        let text = without_mark(&text);
        let mut lines = self.pattern.count_lines(text, &Clock::start());
        if lines.is_err() {
            self.slow_files.fetch_add(1, Ordering::Relaxed);
        }
        let mut any_case = match &self.any_case {
            Some(pattern) if lines == Ok(0) && !self.has_hit.load(Ordering::Relaxed) => {
                pattern.count_lines(text, &Clock::start()).unwrap_or(0)
            }
            _ => 0,
        };
        let mut is_generated = false;
        if matches!(lines, Ok(count) if count + any_case > 0) {
            // A folder on the way may be a link.
            if link_free.is_file(root, path) {
                is_generated = self.config.skip_bundled_files && is_bundled_text(path, bytes);
            } else {
                (lines, any_case) = (Ok(0), 0);
            }
        }
        if matches!(lines, Ok(count) if count > 0) && !is_generated {
            self.has_hit.store(true, Ordering::Relaxed);
        }
        Ok(Seen { lines, any_case, is_utf8, is_generated })
    }
}

fn scan(
    config: &Config,
    request: &Request,
    pattern: &Pattern,
    is_wanted: &(dyn Fn(&str) -> bool + Sync),
) -> Result<Scan, Refusal> {
    let has_other_case =
        !(request.regex || request.ignore_case || request.as_rows || request.skips_other);
    let in_any_case = || Pattern::new(&Request { ignore_case: true, ..request.clone() });
    let stop = request.bounds.as_ref().map(|bounds| &*bounds.stop);
    let scanner = Scanner {
        config,
        stop,
        pattern,
        any_case: has_other_case.then(in_any_case).transpose()?,
        has_hit: AtomicBool::new(false),
        slow_files: AtomicUsize::new(0),
    };
    let wanted = Wanted::new(config, request.in_path.as_deref());
    let mut looked = match &request.files {
        Some(given) => {
            let given = given.iter().filter(|path| wanted.has(path) && is_wanted(path));
            scanner.look(given.cloned().collect())
        }
        None => scanner.look_into_all(&wanted, is_wanted)?,
    };
    if is_set(stop) {
        return Err(Refusal("Stopped, because nobody waits for the answer any more.".to_owned()));
    }
    if let Some(asked) = request.in_path.as_ref().filter(|_| looked.is_empty())
        && !request.may_have_no_files
    {
        return Err(Refusal(format!("No files in \"{asked}\".")));
    }
    looked.par_sort_unstable_by(|(a, _), (b, _)| js::compare(a, b));
    let scan = sum_up(config, looked, pattern.is_beyond_ascii);
    if let Some(files) = scan.left_out.too_slow.get(..MOST_SLOW_FILES) {
        return Err(Refusal(format!(
            "Stopped: the regular expression takes more than a second for one file, in {}. A repetition inside a repetition, such as (a+)+, can take forever.",
            files.join(", ")
        )));
    }
    Ok(scan)
}

fn is_set(stop: Option<&AtomicBool>) -> bool {
    stop.is_some_and(|stop| stop.load(Ordering::Acquire))
}

fn sum_up(config: &Config, looked: Looked, is_beyond_ascii: bool) -> Scan {
    let mut scan = Scan::default();
    let spelling = DiskSpelling::of(&config.root);
    let mut names = FxHashSet::default();
    for (path, seen) in looked {
        let seen = match seen {
            Ok(seen) => seen,
            Err(problem) => {
                scan.left_out.add(path, problem);
                continue;
            }
        };
        let Ok(lines) = seen.lines else {
            scan.left_out.too_slow.push(path);
            continue;
        };
        scan.searched += 1;
        if is_beyond_ascii && !seen.is_utf8 {
            scan.left_out.not_utf8.push(path.clone());
        }
        if lines + seen.any_case == 0 {
            continue;
        }
        let path = spelling.as_ref().map_or_else(|| path.clone(), |disk| disk.spell(&path));
        // Git may know a file by two names on a disk that ignores case.
        if !names.insert(path.clone()) {
            continue;
        }
        match (lines, seen.is_generated) {
            (0, true) => {}
            (0, false) => {
                scan.any_case.lines += seen.any_case;
                scan.any_case.files += 1;
            }
            (_, true) => scan.left_out.generated.push(path),
            (_, false) => scan.found.push((path, lines)),
        }
    }
    scan
}

impl LeftOut {
    fn add(&mut self, path: String, problem: Problem) {
        let list = match problem {
            Problem::Missing => return,
            Problem::Binary => {
                self.binary += 1;
                return;
            }
            Problem::Link => &mut self.links,
            Problem::Pipe => &mut self.pipes,
            Problem::Repository => &mut self.repositories,
            Problem::TooBig => &mut self.too_big,
            Problem::Unreadable => &mut self.unreadable,
        };
        list.push(path);
    }
}

/// JavaScript leaves out the byte order mark.
fn without_mark(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

fn choose_and_name(
    config: &Config,
    index: Option<&Connection>,
    request: &Request,
    scan: &Scan,
    pattern: &Pattern,
) -> Result<Answer, Failure> {
    let tests = index.map(indexed_tests).transpose()?.unwrap_or_default();
    let mut files: Vec<_> = scan
        .found
        .iter()
        .map(|(path, lines)| Found {
            path: path.clone(),
            lines: *lines,
            section: Section::of(path, &tests),
        })
        .collect();
    let asked: Vec<_> = Section::ALL
        .into_iter()
        .filter(|section| request.only.is_none_or(|only| only == *section))
        .collect();
    let count = choice::count(
        files.iter().filter(|file| asked.contains(&file.section)).map(|file| file.lines),
    );
    check_size(count.lines, request)?;
    let mut reader = Reader::new(config, index, request, pattern);
    let hits = choice::choose(&files, &asked, request.limit, |file| reader.read(file))?;
    let Reader { unparsed, hashes, read, .. } = reader;
    for file in &mut files {
        // Somebody may have changed it since it was counted.
        file.lines = read.get(&file.path).copied().unwrap_or(file.lines);
    }
    Ok(Answer {
        count,
        shown: hits.len(),
        sections: choice::count_sections(&files, &hits),
        languages_without_functions: without_functions(&Enclosing::new(index), &hits)?,
        hits,
        unparsed,
        hashes,
        searched_files: 0,
        any_case: None,
        left_out: LeftOut::default(),
    })
}

fn indexed_tests(db: &Connection) -> rusqlite::Result<FxHashSet<String>> {
    db.prepare("SELECT path FROM test_files")?.query_map([], |row| row.get(0))?.collect()
}

fn without_functions(enclosing: &Enclosing, hits: &[Hit]) -> rusqlite::Result<Vec<String>> {
    let mut endings = Vec::new();
    for Hit { file_path, .. } in hits {
        if let Some(ending) = section::ending(file_path)
            && section::is_code(file_path)
            && !endings.contains(&ending)
            && !enclosing.has_functions(file_path)?
        {
            endings.push(ending);
        }
    }
    endings.sort_unstable_by(|a, b| js::compare(a, b));
    Ok(endings.into_iter().map(|ending| format!(".{ending}")).collect())
}

fn check_size(found: usize, request: &Request) -> Result<(), Refusal> {
    let Some(Bounds { most, .. }) = &request.bounds else { return Ok(()) };
    let asked = match request.limit {
        Limit::All => found,
        Limit::Most(limit) => limit.min(found),
        Limit::Choice => found.min(1),
    };
    let lines = asked * (1 + 2 * request.context);
    if lines <= most.lines {
        return Ok(());
    }
    let (many, most) = (js::number_with_commas(lines), js::number_with_commas(most.lines));
    if request.as_rows {
        return Err(too_many_hits(
            &format!("{many} lines have the text"),
            &format!("{most} lines"),
        ));
    }
    Err(Refusal(format!(
        "{many} lines are too many for one answer, at most {most}. Set a lower \"limit\" or \"context\", or narrow with \"in\" or \"only\"."
    )))
}

fn too_many_hits(found: &str, most: &str) -> Refusal {
    Refusal(format!(
        "{found}, too much for `hits` on a server: at most {most}. Narrow it with \"in\", \"whole_word\" or a longer text. The command line has no limit."
    ))
}

/// Reads the hits of the files that are shown.
struct Reader<'a> {
    config: &'a Config,
    enclosing: Enclosing<'a>,
    request: &'a Request,
    pattern: &'a Pattern,
    bytes: Vec<u8>,
    units: usize,
    unparsed: Vec<String>,
    hashes: Vec<(String, String)>,
    read: FxHashMap<String, usize>,
}

impl<'a> Reader<'a> {
    fn new(
        config: &'a Config,
        index: Option<&'a Connection>,
        request: &'a Request,
        pattern: &'a Pattern,
    ) -> Self {
        Self {
            config,
            enclosing: Enclosing::new(index),
            request,
            pattern,
            bytes: Vec::new(),
            units: 0,
            unparsed: Vec::new(),
            hashes: Vec::new(),
            read: FxHashMap::default(),
        }
    }

    fn read(&mut self, file: &Found) -> Result<Vec<Hit>, Failure> {
        // A file that is gone meanwhile has no hits.
        if files::read(&self.config.root, &file.path, MOST_BYTES, &mut self.bytes).is_err() {
            self.bytes.clear();
        }
        let whole = String::from_utf8_lossy(&self.bytes);
        let text = without_mark(&whole);
        let containers = self.enclosing.read(&file.path, text)?.ok();
        if containers.is_none() {
            self.unparsed.push(file.path.clone());
        }
        let matches = self.pattern.matches(text, &Clock::start()).unwrap_or_default();
        let around = self.request.context;
        let lines: Vec<&str> = if around > 0 { lines_of(text) } else { Vec::new() };
        let near = |lines: Range<usize>, all: &[&str]| {
            Some(all[lines].iter().map(|line| cut_end(line)).collect())
        };
        let mut hits = Vec::with_capacity(matches.len());
        for found in matches {
            let (line, index) = (found.line, found.index);
            let line_start = count(index + 1);
            let column_start = js::utf16_len(&line[..found.place.start]);
            let column_end = column_start + js::utf16_len(&line[found.place.clone()]);
            let (text, cut) = if self.request.as_rows {
                self.units += js::utf16_len(line) as usize;
                self.check_units()?;
                (line.to_owned(), None)
            } else {
                cut_line(line, column_start)
            };
            let symbol = containers.as_ref().and_then(|all| all.at(line_start, line, column_start));
            hits.push(Hit {
                file_path: file.path.clone(),
                line_start,
                column_start,
                column_end,
                text,
                cut,
                section: file.section,
                syntax_error_line: containers
                    .as_ref()
                    .and_then(|all| all.unread_part(line_start, symbol.as_ref())),
                symbol,
                before: (around > 0)
                    .then(|| near(index.saturating_sub(around)..index, &lines))
                    .flatten(),
                after: (around > 0)
                    .then(|| near(index + 1..(index + 1 + around).min(lines.len()), &lines))
                    .flatten(),
                more_in_symbol: None,
            });
        }
        self.read.insert(file.path.clone(), hits.len());
        if self.request.as_rows && !hits.is_empty() && self.enclosing.has_functions(&file.path)? {
            self.hashes.push((file.path.clone(), codemap_text::hash(text)));
        }
        Ok(hits)
    }

    fn check_units(&self) -> Result<(), Refusal> {
        let most = self.request.bounds.as_ref().and_then(|bounds| bounds.most.units);
        if most.is_none_or(|most| self.units <= most) {
            return Ok(());
        }
        let most = format!("{} characters", js::number_with_commas(most.unwrap_or_default()));
        Err(too_many_hits("The lines with the text are very long", &most))
    }
}

fn lines_of(text: &str) -> Vec<&str> {
    let mut lines: Vec<_> =
        text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    if lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    lines
}

const LINE_UNITS: u32 = 130;
const UNITS_BEFORE: u32 = 40;

/// The part of a long line around `column`, never half a character.
fn cut_line(line: &str, column: u32) -> (String, Option<Cut>) {
    if js::utf16_len(js::trim(line)) <= LINE_UNITS {
        return (line.to_owned(), None);
    }
    let line_length = js::utf16_len(line);
    let start = column.saturating_sub(UNITS_BEFORE).min(line_length.saturating_sub(LINE_UNITS));
    let mut from = js::byte_at(line, start);
    let mut column_start = js::utf16_len(&line[..from]);
    if column_start < start {
        from += line[from..].chars().next().map_or(0, char::len_utf8);
        column_start += 2;
    }
    let to = from + js::byte_at(&line[from..], LINE_UNITS);
    (line[from..to].to_owned(), Some(Cut { column_start, line_length }))
}

fn cut_end(line: &str) -> String {
    let end = js::byte_at(line, LINE_UNITS);
    if end == line.len() { line.to_owned() } else { format!("{}…", &line[..end]) }
}

#[cfg(test)]
mod tests {
    use codemap_project::config::Overrides;

    use super::*;

    #[test]
    fn a_search_ends_when_nobody_waits_for_it() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        std::fs::write(root.join("a.txt"), "HIT").unwrap();
        let state = root.join(".codemap");
        let config = Config::load(root, &state, None, &Overrides::default(), &mut |_| {}).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let bounds = Bounds { most: Most { lines: 1, units: None }, stop: Arc::clone(&stop) };
        let request =
            Request { texts: vec!["HIT".to_owned()], bounds: Some(bounds), ..Request::default() };
        assert_eq!(search(&config, None, &request).unwrap().searched_files, 1);
        stop.store(true, Ordering::Release);
        let refusal = search(&config, None, &request).unwrap_err();
        assert_eq!(refusal.0, "Stopped, because nobody waits for the answer any more.");
    }
}
