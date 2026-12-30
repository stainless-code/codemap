//! `lcov.info`, which knows lines and no statements.
//!
//! <https://github.com/linux-test-project/lcov/blob/master/man/geninfo.1>

use std::collections::{BTreeMap, VecDeque};

use codemap_text::js;
use rustc_hash::FxHashMap;

use crate::report::{FileReport, Function, Report, Statement};

/// What all records about one file say together. Reports are often put together
/// with `cat`, or have a record for each test.
#[derive(Default)]
struct File<'a> {
    /// Whether anything has run the line.
    lines: BTreeMap<i64, bool>,
    /// By line and name, with whether nothing has called it.
    functions: BTreeMap<(i64, &'a str), bool>,
}

/// The functions of the current record. Their counts follow by name, in the
/// same order.
#[derive(Default)]
struct Declared<'a> {
    functions: Vec<(i64, &'a str, Option<i64>)>,
    uncounted: FxHashMap<&'a str, VecDeque<usize>>,
}

pub(crate) fn read(text: &str) -> Result<Report, String> {
    let mut files: BTreeMap<&str, File> = BTreeMap::new();
    let mut declared = Declared::default();
    let mut current: Option<&str> = None;
    for (number, line) in (1..).zip(text.split('\n')) {
        let line = js::trim(line);
        if let Some(path) = line.strip_prefix("SF:") {
            current = Some(path).filter(|path| !path.is_empty());
            continue;
        }
        if line == "end_of_record" {
            declared.add_to(current, &mut files);
            current = None;
        } else if let Some(function) = line.strip_prefix("FN:").and_then(declaration)
            && current.is_some()
        {
            declared.declare(function);
        } else if let Some((calls, name)) = line.strip_prefix("FNDA:").and_then(counted) {
            declared.count(name, calls);
        } else if let Some(data) = line.strip_prefix("DA:") {
            let Some(path) = current else {
                return Err(format!(
                    "LCOV parse error at line {number}: DA: record outside SF: block"
                ));
            };
            let mut parts = data.split(',').map(leading_number);
            if let (Some(Some(line)), Some(Some(hits))) = (parts.next(), parts.next()) {
                let lines = &mut files.entry(path).or_default().lines;
                *lines.entry(line).or_default() |= hits > 0;
            }
        }
    }
    declared.add_to(current, &mut files);
    Ok(Report { files: files.into_iter().map(report).collect(), refused: Vec::new() })
}

impl<'a> Declared<'a> {
    fn declare(&mut self, (line, name): (i64, &'a str)) {
        self.uncounted.entry(name).or_default().push_back(self.functions.len());
        self.functions.push((line, name, None));
    }

    fn count(&mut self, name: &str, calls: i64) {
        if let Some(function) = self.uncounted.get_mut(name).and_then(VecDeque::pop_front) {
            self.functions[function].2 = Some(calls);
        }
    }

    fn add_to(&mut self, path: Option<&'a str>, files: &mut BTreeMap<&'a str, File<'a>>) {
        let Self { functions, .. } = std::mem::take(self);
        let Some(path) = path.filter(|_| !functions.is_empty()) else { return };
        let known = &mut files.entry(path).or_default().functions;
        for (line, name, calls) in functions {
            *known.entry((line, name)).or_insert(true) &= calls == Some(0);
        }
    }
}

fn report((path, file): (&str, File)) -> FileReport {
    let statements = file.lines.into_iter().map(|(line, is_hit)| Statement {
        line,
        column: None,
        end_line: None,
        is_hit,
    });
    let functions = file.functions.into_iter().map(|((line, name), is_never_called)| Function {
        name: name.to_owned(),
        line,
        column: None,
        end_line: None,
        is_never_called,
    });
    FileReport {
        path: path.to_owned(),
        statements: statements.collect(),
        functions: functions.collect(),
    }
}

/// `12,name`, and since LCOV 2 also `12,20,name`
fn declaration(text: &str) -> Option<(i64, &str)> {
    let (line, rest) = counted(text)?;
    Some((line, counted(rest).map_or(rest, |(_, name)| name)))
}

/// `12,name`
fn counted(text: &str) -> Option<(i64, &str)> {
    let (number, name) = text.split_once(',')?;
    let is_number = !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit());
    Some((number.parse().ok().filter(|_| is_number)?, name))
}

/// `parseInt`
fn leading_number(text: &str) -> Option<i64> {
    let text = text.trim_start_matches(js::is_space);
    let sign = usize::from(text.starts_with(['-', '+']));
    let digits = text[sign..].bytes().take_while(u8::is_ascii_digit).count();
    text[..sign + digits].parse().ok()
}
