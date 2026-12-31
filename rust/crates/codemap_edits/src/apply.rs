//! Checks rows against the files on the disk, and writes what they say.

use std::fs;
use std::ops::Range;
use std::path::Path;

use codemap_project::paths;
use codemap_text::{hash, js};
use rusqlite::{Connection, OptionalExtension};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;

use crate::Problem;
use crate::answer::{Answer, ChangedFile, Conflict, Mode, Reason};
use crate::evidence;
use crate::line_edits::{Claim, Refused, claim};
use crate::moving::MovedFile;
use crate::replace::{Changes, Late, NewPlace, NewText, make_all};
use crate::rows::{Edit, Row, is_hash, text, whole_number};
use crate::target::Root;

/// Looks at the files that are about to be written, and may refuse.
pub(crate) type BeforeWrite<'a> = &'a dyn Fn(&[&str]) -> Result<(), Problem>;

/// Writes rows that someone brings along. Without an index, only `if_hash` says
/// whether a file is still the one that a row means.
pub fn apply_rows(
    db: Option<&Connection>,
    root: &Path,
    rows: &[Row],
    mode: Mode,
) -> Result<Answer, Problem> {
    apply(db, root, rows, NewPlaces::default(), mode, &|_| Ok(()))
}

/// Files that get a new place in the same run. The rows name their old one.
#[derive(Clone, Copy, Default)]
pub(crate) struct NewPlaces<'a> {
    pub(crate) files: &'a [MovedFile],
    /// Folders that go with their last file, the deepest one first.
    pub(crate) emptied: &'a [String],
    /// A folder that gets a new name as a whole, instead of its files.
    pub(crate) folder: Option<(&'a str, &'a str)>,
}

impl<'a> NewPlaces<'a> {
    fn on_disk(self, root: &Path, index: &Index) -> rusqlite::Result<Vec<NewPlace<'a>>> {
        let place = |from: &'a str, to: &str, hash| NewPlace {
            name: from,
            from: root.join(from),
            to: root.join(to),
            hash,
        };
        if let Some((from, to)) = self.folder {
            return Ok(vec![place(from, to, None)]);
        }
        let files = self.files.iter();
        files.map(|file| Ok(place(&file.from, &file.to, index.hash_of(&file.from)?))).collect()
    }
}

struct SourceFile {
    text: String,
    hash: String,
    lines: Vec<Range<usize>>,
}

/// A row that fits the file on the disk.
struct Checked<'a> {
    /// Its place in the list.
    index: usize,
    edit: Edit<'a>,
    path: String,
    column: Option<u64>,
    signal: Option<&'a str>,
}

impl Checked<'_> {
    fn conflict(&self, reason: Reason, line: &str) -> Conflict {
        Conflict {
            file_path: self.path.clone(),
            line_start: self.edit.line,
            before_pattern: self.edit.before.to_owned(),
            actual_at_line: line.to_owned(),
            reason,
            signal_id: self.signal.map(str::to_owned),
        }
    }
}

pub(crate) fn apply(
    db: Option<&Connection>,
    root: &Path,
    rows: &[Row],
    places: NewPlaces,
    mode: Mode,
    before_write: BeforeWrite,
) -> Result<Answer, Problem> {
    let named = paths::resolve(&std::path::absolute(root).unwrap_or_default(), "");
    let real = paths::canonical(&named);
    let mut checker = Checker {
        root: Root { named: &named, real: &real },
        index: Index::of(db)?,
        files: FxHashMap::default(),
        named_files: FxHashSet::default(),
        rows: 0,
        conflicts: Vec::new(),
    };
    let mut checked = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        checked.extend(checker.check(index, row)?);
    }
    let Checker { index, files, named_files, rows, mut conflicts, .. } = checker;
    let (edits, refused) = claim_places(&checked, &files);
    conflicts.extend(refused);
    conflicts.sort_by_key(|(index, _)| *index);

    let mut answer = Answer::empty(mode);
    answer.summary.files = named_files.len();
    answer.summary.rows = rows;
    if !conflicts.is_empty() {
        answer.refuse(conflicts.into_iter().map(|(_, conflict)| conflict).collect());
        return Ok(answer);
    }
    let paths: Vec<&str> = edits.iter().map(|file| file.path).collect();
    let moved = places.files.iter().map(|file| file.from.as_str());
    before_write(&paths.iter().copied().chain(moved).collect::<Vec<_>>())?;
    if mode == Mode::DryRun {
        answer.files = paths.into_iter().map(|path| changed(path, 0)).collect();
        return Ok(answer);
    }
    let texts: Vec<_> = edits
        .iter()
        .map(|file| {
            let before = files[file.path].text.as_str();
            let after = with_edits(before, &file.claims);
            NewText { name: file.path, path: real.join(file.path), before, after }
        })
        .collect();
    let changes = Changes {
        places: places.on_disk(&real, &index)?,
        emptied: places.emptied.iter().map(|folder| real.join(folder)).collect(),
        texts,
        files: Vec::new(),
    };
    let late = make_all(&changes)?;
    if !late.is_empty() {
        answer.refuse(late.iter().flat_map(|late| late_conflicts(late, &checked)).collect());
        return Ok(answer);
    }
    answer.files = edits.iter().map(|file| changed(file.path, file.claims.len())).collect();
    answer.applied = !(answer.files.is_empty() && places.files.is_empty());
    answer.summary.files_modified = answer.files.len();
    answer.summary.rows_applied = checked.len();
    Ok(answer)
}

fn changed(path: &str, rows_applied: usize) -> ChangedFile {
    ChangedFile { file_path: path.to_owned(), rows_applied }
}

fn late_conflicts(late: &Late, checked: &[Checked]) -> Vec<Conflict> {
    let text = late.text.as_deref().unwrap_or_default();
    let lines = lines_of(text);
    let rows = checked.iter().filter(|row| row.path == late.name);
    let mut conflicts: Vec<_> = rows
        .map(|row| {
            let line = line_at(&lines, row.edit.line).map_or("", |line| &text[line]);
            row.conflict(late.reason, line)
        })
        .collect();
    if conflicts.is_empty() {
        conflicts.push(Conflict {
            file_path: late.name.to_owned(),
            line_start: 1,
            before_pattern: String::new(),
            actual_at_line: String::new(),
            reason: late.reason,
            signal_id: None,
        });
    }
    conflicts
}

struct Index<'a>(Option<&'a Connection>);

impl<'a> Index<'a> {
    fn of(db: Option<&'a Connection>) -> rusqlite::Result<Self> {
        Ok(Self(match db {
            Some(db) if db.table_exists(None, "files")? => Some(db),
            _ => None,
        }))
    }

    fn hash_of(&self, path: &str) -> rusqlite::Result<Option<String>> {
        let Some(db) = self.0 else { return Ok(None) };
        db.prepare_cached("SELECT content_hash FROM files WHERE path = ?")?
            .query_row([path], |row| row.get(0))
            .optional()
    }
}

/// Where a line is, or what is wrong, with the line if there is one.
type Line = Result<Range<usize>, (Reason, Option<Range<usize>>)>;

struct Checker<'a> {
    root: Root<'a>,
    index: Index<'a>,
    files: FxHashMap<String, SourceFile>,
    named_files: FxHashSet<String>,
    rows: usize,
    conflicts: Vec<(usize, Conflict)>,
}

impl Checker<'_> {
    fn check<'r>(&mut self, index: usize, input: &'r Row) -> Result<Option<Checked<'r>>, Problem> {
        let (row, recorded) = evidence::unpack(input);
        let Some(edit) = Edit::of(row) else { return Ok(None) };
        self.rows += 1;
        let signal = text(input, "signal_id");
        let target = self.root.find(edit.file_path);
        let named = target.as_ref().map_or_else(|(path, _)| path, |target| &target.path);
        self.named_files.insert(named.clone());
        let mut checked = Checked { index, edit, path: String::new(), column: None, signal };
        let target = match target {
            Ok(target) => target,
            Err((_, reason)) => {
                checked.edit.file_path.clone_into(&mut checked.path);
                self.conflicts.push((index, checked.conflict(reason, "")));
                return Ok(None);
            }
        };
        checked.path = target.path;
        let found = self.find_line(&mut checked, row, &target.written)?;
        let found = match (found, recorded) {
            (Ok(line), Some(recorded)) => {
                let hash_of = |path: &str| self.index.hash_of(path);
                match evidence::check(row, recorded, hash_of)? {
                    Some(reason) => Err((reason, None)),
                    None => Ok(line),
                }
            }
            (found, _) => found,
        };
        Ok(match found {
            Ok(_) => Some(checked),
            Err((reason, line)) => {
                let line = line.map_or("", |line| &self.files[&checked.path].text[line]);
                self.conflicts.push((index, checked.conflict(reason, line)));
                None
            }
        })
    }

    /// Where the line is in its file, if everything is as the row says.
    fn find_line(
        &mut self,
        checked: &mut Checked,
        row: &Row,
        written: &str,
    ) -> Result<Line, Problem> {
        let refuse = |reason| Ok(Err((reason, None)));
        checked.column = match row.get("column_start") {
            None | Some(Value::Null) => None,
            Some(column) => match whole_number(column) {
                Some(column) => Some(column),
                None => return refuse(Reason::InvalidColumn),
            },
        };
        let path = &checked.path;
        if !self.files.contains_key(path) {
            match read(&self.root.real.join(path)) {
                Ok(file) => self.files.insert(path.clone(), file),
                Err(reason) => return refuse(reason),
            };
        }
        let file = &self.files[path];
        let expected = match row.get("if_hash") {
            Some(Value::String(expected)) if is_hash(expected) => Some(expected.to_lowercase()),
            Some(_) => return refuse(Reason::InvalidIfHash),
            None => match self.index.hash_of(written)? {
                None if written != path => self.index.hash_of(path)?,
                hash => hash,
            },
        };
        if expected.is_some_and(|expected| expected != file.hash) {
            return refuse(Reason::FileChanged);
        }
        let Some(line) = line_at(&file.lines, checked.edit.line) else {
            return refuse(Reason::LineOutOfRange);
        };
        Ok(if file.text[line.clone()].contains(checked.edit.before) {
            Ok(line)
        } else {
            Err((Reason::LineDrifted, Some(line)))
        })
    }
}

fn read(path: &Path) -> Result<SourceFile, Reason> {
    // A pipe would be read forever.
    if !path.metadata().is_ok_and(|found| found.is_file()) {
        return Err(Reason::FileMissing);
    }
    let bytes = fs::read(path).map_err(|_| Reason::FileMissing)?;
    let text = String::from_utf8(bytes).map_err(|_| Reason::NotUtf8)?;
    Ok(SourceFile { hash: hash(&text), lines: lines_of(&text), text })
}

/// Without their line breaks, LF or CRLF.
fn lines_of(text: &str) -> Vec<Range<usize>> {
    let mut start = 0;
    let mut lines = Vec::new();
    for (end, _) in text.match_indices('\n') {
        let line = &text[start..end];
        lines.push(start..start + line.strip_suffix('\r').unwrap_or(line).len());
        start = end + 1;
    }
    lines.push(start..text.len());
    lines
}

fn line_at(lines: &[Range<usize>], line: u64) -> Option<Range<usize>> {
    lines.get(usize::try_from(line).ok()?.checked_sub(1)?).cloned()
}

struct FileEdits<'a> {
    path: &'a str,
    /// Bytes of the file.
    claims: Vec<Claim>,
}

/// Rows with a column choose first, and the others take what is left.
fn claim_places<'a>(
    checked: &'a [Checked],
    files: &FxHashMap<String, SourceFile>,
) -> (Vec<FileEdits<'a>>, Vec<(usize, Conflict)>) {
    let mut order: Vec<&Checked> = checked.iter().collect();
    order.sort_by_key(|row| row.column.is_none());
    let mut lines: FxHashMap<(&str, u64), Vec<Claim>> = FxHashMap::default();
    let mut refused = Vec::new();
    for row in order {
        let Edit { line, before, after, .. } = row.edit;
        let file = &files[&row.path];
        let text = line_at(&file.lines, line).map_or("", |line| &file.text[line]);
        let claims = lines.entry((&row.path, line)).or_default();
        if let Err(problem) = claim(text, before, after, row.column, claims) {
            let reason = match problem {
                Refused::NotFound => Reason::LineDrifted,
                Refused::Taken => Reason::Duplicate,
            };
            refused.push((row.index, row.conflict(reason, text)));
        }
    }
    let mut by_file: FxHashMap<&str, Vec<Claim>> = FxHashMap::default();
    let mut lines: Vec<_> = lines.into_iter().collect();
    lines.sort_by_key(|((_, line), _)| *line);
    for ((path, line), mut claims) in lines {
        let start = line_at(&files[path].lines, line).map_or(0, |line| line.start);
        claims.sort_by_key(|claim| claim.place.start);
        by_file.entry(path).or_default().extend(claims.into_iter().map(|claim| Claim {
            place: start + claim.place.start..start + claim.place.end,
            ..claim
        }));
    }
    let mut edits: Vec<_> =
        by_file.into_iter().map(|(path, claims)| FileEdits { path, claims }).collect();
    edits.sort_by(|a, b| js::compare(a.path, b.path));
    (edits, refused)
}

/// `claims` are in order and don't overlap.
pub fn with_edits(text: &str, claims: &[Claim]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut done = 0;
    for Claim { place, after } in claims {
        out.push_str(&text[done..place.start]);
        out.push_str(after);
        done = place.end;
    }
    out.push_str(&text[done..]);
    out
}
