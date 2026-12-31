//! Gives a symbol another name.

mod check;
mod collisions;
pub(crate) mod exports;
mod in_markup;
pub(crate) mod modules;
mod private_member;
mod python;
pub(crate) mod skipped;
mod taken_out;
mod uses;
mod words;

use std::collections::BTreeSet;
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
use check::Check;
use exports::Exports;
use modules::Lookup;
use private_member::{Member, Uses, declared_at};
pub(crate) use python::{
    Look, Mentions, PythonRename, has_tests, is_for_python, module_of_object, reaches,
};
use skipped::{Search, Unseen, broken_files, in_order};
use taken_out::TakenOut;

pub(crate) const RECIPE: &str = "rename-preview";

/// What the recipe `rename-preview` is asked for. Names are without a `#`, as in
/// the index.
#[expect(clippy::struct_excessive_bools, reason = "each one is a question of its own")]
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
    /// `codemap rename '#size' count` means a member with a `#`.
    old_has_hash: bool,
    new_has_hash: bool,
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
        let name = |index: usize| {
            let name = text(index).unwrap_or_default();
            match name.strip_prefix('#') {
                Some(own) => (own.to_owned(), true),
                None => (name, false),
            }
        };
        let ((old_name, old_has_hash), (new_name, new_has_hash)) = (name(0), name(1));
        Self {
            old_has_hash,
            new_has_hash,
            old_name,
            new_name,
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

    /// The names as the rows of the recipe have them.
    pub(crate) fn name_values(&self) -> [Value; 2] {
        [Value::Text(self.old_name.clone()), Value::Text(self.new_name.clone())]
    }

    /// For the same rename in the other half of a declaration file.
    fn in_file_beside(&self, file: String) -> Self {
        Self { define_in: Some(file), define_line: None, kind: None, ..self.clone() }
    }

    /// For the same rename without its filters.
    fn values_for_all(&self) -> [Value; 8] {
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
            if parts.member(rename, |_| ()).is_some() {
                let reason = "it is a private member of a class, which these rows don't know. `codemap rename` with --dry-run says what it would change.";
                return Ok(Some(said(reason)));
            }
            Ok(parts.check(rename, &[]).err().map(|reason| said(&reason)))
        })
    }

    /// `rows` are those of the recipe, and `rows_for` asks it with other values.
    pub(crate) fn rename(
        &self,
        rename: &Rename,
        rows: &[Row],
        rows_for: impl Fn(&[Value]) -> Result<Vec<Row>, Problem>,
        unseen: impl FnOnce() -> Result<Unseen, Problem>,
    ) -> Result<Renamed, Problem> {
        self.open(&rename.old_name, |parts| {
            let refused = |reason: String| Problem::Refused(said(&reason));
            let member = parts.member(rename, |member| match member.refusal() {
                Some(reason) => Err(reason),
                None => Ok((member.uses(), member.declared.is_parameter)),
            });
            let member = member.transpose().map_err(refused)?;
            let of_member = match member {
                Some((uses, false)) => {
                    return Ok(Renamed { rows: uses.rows, skipped: uses.skipped });
                }
                Some((uses, true)) => uses,
                None => Uses::default(),
            };
            let sites: Vec<Site> = rows.iter().filter_map(Site::of).collect();
            let exports =
                parts.check(rename, &sites).map_err(|reason| Problem::Refused(said(&reason)))?;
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
            let mut unwritable = BTreeSet::new();
            let mut corrected = Vec::with_capacity(rows.len());
            for row in rows.iter().filter_map(|row| taken_out.correct(row, rename)) {
                let place = Site::of(&row).map(|site| (site.file.to_owned(), site.line));
                match in_markup::correct(row, rename, parts.sources) {
                    Some(row) => corrected.push(row),
                    None => unwritable.extend(place),
                }
            }
            let rows = corrected;
            let sites: Vec<Site> = rows.iter().filter_map(Site::of).collect();
            let mut skipped = search.find(&sites, &through_modules, &parts.broken, &unseen()?);
            let mut left_out = if rename.leaves_places_out() {
                rows_for(&rename.values_for_all())?
            } else {
                Vec::new()
            };
            let define_in =
                exports.definitions.iter().find(|it| rename.define_in.as_ref() == Some(it));
            for file in define_in.iter().flat_map(|file| files_beside(file)) {
                if parts.ask.has(
                    "SELECT 1 FROM exports WHERE file_path = ? AND name = ?",
                    [&file, &rename.old_name],
                ) {
                    left_out.extend(rows_for(&rename.in_file_beside(file).values_for_all())?);
                }
            }
            let known: FxHashSet<(&str, u64)> = sites
                .iter()
                .map(|site| (site.file, site.line.into()))
                .chain(skipped.iter().map(|at| (at.file_path.as_str(), at.line_start)))
                .collect();
            let left_out = left_out
                .iter()
                .filter_map(Site::of)
                .filter(|site| !known.contains(&(site.file, site.line.into())))
                .map(|site| (site.file.to_owned(), site.line))
                .collect();
            skipped.extend(in_order(left_out));
            skipped.extend(in_order(unwritable));
            // `constructor(private name)` is a parameter and a member.
            let rows = [rows, of_member.rows].concat();
            skipped.extend(of_member.skipped);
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
    /// Looks at the private member that is renamed, if it is one.
    fn member<T>(&'a self, rename: &'a Rename, look: impl FnOnce(&Member) -> T) -> Option<T> {
        let Self { ask, sources, lookup, broken } = self;
        let targets = Check { rename, ask, sources, lookup, broken }.members()?;
        let first = targets.first()?;
        let source = sources.tree(&first.file)?;
        let places: Vec<(u32, u32)> =
            targets.iter().map(|target| (target.line, target.column)).collect();
        let declared = declared_at(&source, &places)?;
        let class_name = first.parent();
        Some(look(&Member { rename, ask, sources, file: &first.file, class_name, declared }))
    }

    fn check(&'a self, rename: &'a Rename, sites: &[Site]) -> Result<Exports<'a>, String> {
        let Self { ask, sources, lookup, broken } = self;
        Check { rename, ask, sources, lookup, broken }.run(sites)
    }
}

/// `lib.js` for `lib.d.ts`, and the other way round. The compiler reads the types
/// of one and the program runs the other, so both need the same names.
fn files_beside(file: &str) -> Vec<String> {
    const PAIRS: [(&str, &str); 4] =
        [(".d.ts", ".js"), (".d.ts", ".jsx"), (".d.mts", ".mjs"), (".d.cts", ".cjs")];
    let other = |from: &str, to: &str| Some(format!("{}{to}", file.strip_suffix(from)?));
    let both = PAIRS.iter().flat_map(|(types, code)| [other(types, code), other(code, types)]);
    both.flatten().collect()
}

pub(crate) fn said(reason: &str) -> String {
    format!("codemap rename: {reason}")
}
