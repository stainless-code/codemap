//! Gives a symbol another name.

mod check;
mod collisions;
pub(crate) mod exports;
pub(crate) mod modules;
pub(crate) mod skipped;
mod taken_out;
mod uses;
mod words;

use std::path::Path;

use codemap_js::Allocator;
use codemap_modules::Modules;
use codemap_text::js;
use rusqlite::Connection;
use rusqlite::types::Value;
use rustc_hash::FxHashSet;

pub(crate) use check::{RESERVED_WORDS, cant_follow, is_member};

use crate::ask::Ask;
use crate::rows::{Row, text, whole_number};
use crate::sources::Sources;
use crate::{Place, Problem};
use check::{Check, Checked};
use modules::Lookup;
use skipped::{Search, broken_files, in_order};
use taken_out::TakenOut;

pub(crate) const RECIPE: &str = "rename-preview";

/// What the recipe `rename-preview` is asked for.
#[derive(Clone, Debug)]
pub(crate) struct Rename {
    pub(crate) old_name: String,
    pub(crate) new_name: String,
    pub(crate) kind: Option<String>,
    in_file: Option<String>,
    pub(crate) has_tests: bool,
    has_re_exports: bool,
    pub(crate) define_in: Option<String>,
    pub(crate) define_line: Option<i64>,
}

impl Rename {
    /// `values` are those of the parameters, in their order.
    pub(crate) fn of(values: &[Value]) -> Self {
        let text = |index: usize| match values.get(index) {
            Some(Value::Text(text)) => Some(text.clone()),
            Some(Value::Integer(number)) => Some(number.to_string()),
            _ => None,
        };
        let is_on = |index: usize| values.get(index) != Some(&Value::Integer(0));
        Self {
            old_name: text(0).unwrap_or_default(),
            new_name: text(1).unwrap_or_default(),
            kind: text(2),
            in_file: text(3),
            has_tests: is_on(4),
            has_re_exports: is_on(5),
            define_in: text(6),
            define_line: match values.get(7) {
                Some(Value::Integer(line)) => Some(*line),
                _ => None,
            },
        }
    }

    /// For the same rename without its filters.
    pub(crate) fn values_for_all(&self) -> [Value; 8] {
        let text = |text: &Option<String>| text.clone().map_or(Value::Null, Value::Text);
        [
            Value::Text(self.old_name.clone()),
            Value::Text(self.new_name.clone()),
            text(&self.kind),
            Value::Null,
            Value::Integer(1),
            Value::Integer(1),
            text(&self.define_in),
            self.define_line.map_or(Value::Null, Value::Integer),
        ]
    }

    fn leaves_places_out(&self) -> bool {
        self.in_file.is_some() || !self.has_tests || !self.has_re_exports
    }
}

/// A place that a row changes.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Site<'a> {
    pub(crate) file: &'a str,
    pub(crate) line: u32,
    pub(crate) column: u32,
    /// `location_kind`
    pub(crate) kind: &'a str,
    before: &'a str,
    after: &'a str,
}

impl<'a> Site<'a> {
    pub(crate) fn of(row: &'a Row) -> Option<Self> {
        let number = |name: &str| u32::try_from(row.get(name).and_then(whole_number)?).ok();
        Some(Self {
            file: text(row, "file_path")?,
            line: number("line_start")?,
            column: number("column_start").unwrap_or_default(),
            kind: text(row, "location_kind").unwrap_or_default(),
            before: text(row, "before_pattern").unwrap_or_default(),
            after: text(row, "after_pattern").unwrap_or_default(),
        })
    }

    /// `fn` in `L.fn`
    fn name_column(&self, name: &str) -> u32 {
        (self.column + js::utf16_len(self.before)).saturating_sub(js::utf16_len(name))
    }
}

/// What a rename writes, and what it leaves alone.
pub(crate) struct Renamed {
    pub(crate) rows: Vec<Row>,
    pub(crate) skipped: Vec<Place>,
}

/// The project and what is known of it.
pub(crate) struct Project<'a> {
    pub(crate) db: &'a Connection,
    pub(crate) root: &'a Path,
    pub(crate) modules: &'a Modules,
}

impl Project<'_> {
    /// Why this rename is refused, without looking at any rows.
    pub(crate) fn refusal(&self, rename: &Rename) -> Result<Option<String>, Problem> {
        self.open(&rename.old_name, |parts| {
            Ok(parts.check(rename, &[]).err().map(|reason| said(&reason)))
        })
    }

    /// `rows` are those of the recipe. `all_rows` gives those without the
    /// filters, and `unread` lists the files with scripts in them, such as Vue.
    pub(crate) fn rename(
        &self,
        rename: &Rename,
        rows: &[Row],
        all_rows: impl FnOnce() -> Result<Vec<Row>, Problem>,
        unread: impl FnOnce() -> Result<Vec<String>, Problem>,
    ) -> Result<Renamed, Problem> {
        self.open(&rename.old_name, |parts| {
            let sites: Vec<Site> = rows.iter().filter_map(Site::of).collect();
            let Checked { exports, meant } =
                parts.check(rename, &sites).map_err(|reason| Problem::Refused(said(&reason)))?;
            let is_meant =
                |site: &Site| meant.has(parts.sources, site.file, site.line, site.column);
            let search = Search {
                ask: parts.ask,
                sources: parts.sources,
                lookup: parts.lookup,
                exports: &exports,
                old_name: &rename.old_name,
            };
            let through_modules = search.uses_through_modules();
            let taken_out = TakenOut::new(&through_modules, &exports)
                .map_err(|reason| Problem::Refused(said(&reason)))?;
            let rows: Vec<Row> = rows
                .iter()
                .filter(|row| Site::of(row).is_some_and(|site| is_meant(&site)))
                .filter_map(|row| taken_out.correct(row, rename))
                .collect();
            let sites: Vec<Site> = rows.iter().filter_map(Site::of).collect();
            let mut skipped = search.find(&sites, &through_modules, &parts.broken, &unread()?);
            if rename.leaves_places_out() {
                let all = all_rows()?;
                let all = all.iter().filter_map(Site::of).filter(is_meant);
                let known: FxHashSet<(&str, u64)> = sites
                    .iter()
                    .map(|site| (site.file, site.line.into()))
                    .chain(skipped.iter().map(|at| (at.file_path.as_str(), at.line_start)))
                    .collect();
                let left_out = all
                    .filter(|site| !known.contains(&(site.file, site.line.into())))
                    .map(|site| (site.file.to_owned(), site.line))
                    .collect();
                skipped.extend(in_order(left_out));
            }
            Ok(Renamed { rows, skipped })
        })
    }

    fn open<T>(
        &self,
        old_name: &str,
        then: impl FnOnce(&Parts) -> Result<T, Problem>,
    ) -> Result<T, Problem> {
        let arena = Allocator::default();
        let ask = Ask::new(self.db);
        let sources = Sources::new(&arena, self.root);
        let lookup = Lookup::new(&ask, self.modules);
        let broken = broken_files(&ask, &sources, old_name);
        let result = then(&Parts { ask: &ask, sources: &sources, lookup: &lookup, broken });
        ask.finish()?;
        result
    }
}

struct Parts<'a, 's> {
    ask: &'a Ask<'a>,
    sources: &'a Sources<'s>,
    lookup: &'a Lookup<'a>,
    /// Files with a syntax error that have the name.
    broken: Vec<String>,
}

impl<'a> Parts<'a, '_> {
    fn check(&'a self, rename: &'a Rename, sites: &[Site]) -> Result<Checked<'a>, String> {
        let Self { ask, sources, lookup, broken } = self;
        Check { rename, ask, sources, lookup, broken }.run(sites)
    }
}

fn said(reason: &str) -> String {
    format!("codemap rename: {reason}")
}
