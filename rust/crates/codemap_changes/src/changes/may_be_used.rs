//! Removed things that no code is known to use, but something speaks against it: only the
//! name fits, a text names it, or a tool runs it. `impact` and the lists of unused code
//! know the rules.

use std::rc::Rc;

use codemap_db::rusqlite;
use codemap_impact::{
    Asked, MemberUse, Place, RunBy, UnusedLists as _, find_asked_names, find_member_uses,
    who_runs_member,
};
use codemap_project::{Config, Refusal};
use codemap_query::{RulesOfLists, who_names_file};
use codemap_text::has_python_ending;
use indexmap::IndexSet;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::Problem;
use super::compare::Side;
use super::declarations::Declaration;
use super::facts::RemovedDeclaration;
use crate::comment::code;
use crate::sql::{list, rows};

/// Beyond this, nobody counts on.
const MOST: usize = 100;
const NAMED: usize = 3;

/// The first reason that there is.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct MayBeUsed {
    #[serde(flatten)]
    pub removed: RemovedDeclaration,
    pub reason: Reason,
    /// The words of `unimported-exports`, if the reason is `lists`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// The decorator or the class.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub who: Option<String>,
    /// The first places.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub places: Vec<String>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub more_places: usize,
    /// There are even more, and nobody counted them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_cut: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "MayBeUsedReason")]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// Code reads it from an object of its class.
    Used,
    /// `client.options`, and nobody knows what `client` is.
    NameFits,
    /// `getattr(part, "save")`
    AskedByName,
    /// Python calls it, such as `__len__`.
    Language,
    /// A package may ask for a name such as `__rich_repr__`.
    Convention,
    Decorator,
    ClassDecorator,
    /// A class above it isn't in the project.
    BaseClass,
    /// The lists of unused code don't call it unused.
    Lists,
}

#[expect(clippy::trivially_copy_pass_by_ref, reason = "`serde` passes it like this")]
const fn is_zero(value: &usize) -> bool {
    *value == 0
}

struct Doubt {
    reason: Reason,
    why: Option<String>,
    who: Option<String>,
    places: Vec<String>,
    is_cut: bool,
}

impl Doubt {
    fn new(reason: Reason) -> Self {
        Self { reason, why: None, who: None, places: Vec::new(), is_cut: false }
    }
}

pub(super) struct Search<'a> {
    pub(super) config: &'a Config,
    pub(super) before: &'a Side<'a>,
    pub(super) now: &'a Side<'a>,
    /// The files of the change.
    pub(super) changed: &'a IndexSet<String>,
    /// Lines that the answer names already.
    pub(super) said: FxHashSet<&'a Place>,
}

impl Search<'_> {
    /// Those that nothing speaks for, and the others with a reason.
    pub(super) fn sort(
        &self,
        removed: Vec<(&Rc<Declaration>, RemovedDeclaration)>,
    ) -> Result<(Vec<RemovedDeclaration>, Vec<MayBeUsed>), Problem> {
        let asked: Vec<Asked> = removed.iter().map(|(one, _)| asked_of(one)).collect();
        let is_python = |one: &Declaration| has_python_ending(&one.file_path);
        let asked_in = if removed.iter().any(|(one, _)| is_python(one)) {
            find_asked_names(self.now.db, &asked)?
        } else {
            vec![Vec::new(); removed.len()]
        };
        let (mut unused, mut open) = (Vec::new(), Vec::new());
        for ((declaration, removed), asked_in) in removed.into_iter().zip(asked_in) {
            let Some(doubt) = self.doubt_of(declaration, &asked_in)? else {
                unused.push(removed);
                continue;
            };
            let Doubt { reason, why, who, mut places, is_cut } = doubt;
            let more_places = places.len().saturating_sub(NAMED);
            places.truncate(NAMED);
            open.push(MayBeUsed { removed, reason, why, who, places, more_places, is_cut });
        }
        Ok((unused, open))
    }

    fn doubt_of(
        &self,
        declaration: &Declaration,
        asked_in: &[Place],
    ) -> Result<Option<Doubt>, Problem> {
        let is_python = has_python_ending(&declaration.file_path);
        let run_by = if is_python && declaration.is_member {
            who_runs_member(self.before.db, &declaration.ids)?
        } else {
            None
        };
        // Code hardly writes `x.__len__`.
        if run_by == Some(RunBy::Language) {
            return Ok(Some(Doubt::new(Reason::Language)));
        }
        if declaration.is_member
            && let Some(doubt) = self.uses_of_member(declaration, is_python)?
        {
            return Ok(Some(doubt));
        }
        if !is_python {
            return Ok(None);
        }
        let of_lists = if declaration.is_member { None } else { self.doubt_of_lists(declaration)? };
        if of_lists.as_ref().is_some_and(|doubt| !doubt.places.is_empty()) {
            return Ok(of_lists);
        }
        if !asked_in.is_empty() {
            let places = asked_in.iter().map(Place::to_string).collect();
            return Ok(Some(Doubt { places, ..Doubt::new(Reason::AskedByName) }));
        }
        if declaration.is_member {
            return Ok(run_by.map(|by| {
                let (reason, who) = match by {
                    RunBy::Language => (Reason::Language, None),
                    RunBy::Convention => (Reason::Convention, None),
                    RunBy::Decorator(name) => (Reason::Decorator, Some(name)),
                    RunBy::ClassDecorator(name) => (Reason::ClassDecorator, Some(name)),
                    RunBy::BaseClass(name) => (Reason::BaseClass, Some(name)),
                };
                Doubt { who, ..Doubt::new(reason) }
            }));
        }
        Ok(of_lists)
    }

    /// Lines of files that the change leaves alone are the same on both sides. Those of
    /// the others are read as they are now.
    fn uses_of_member(
        &self,
        declaration: &Declaration,
        is_python: bool,
    ) -> rusqlite::Result<Option<Doubt>> {
        let Declaration { ids, kind, name_in_owner, .. } = declaration;
        let name = name_in_owner.trim_start_matches('#');
        if name.len() < name_in_owner.len() {
            // Only its own class can use `#name`.
            return Ok(None);
        }
        let (mut uses, is_cut) =
            find_member_uses(self.before.db, ids, name, kind == "setter", MOST)?;
        uses.retain(|one| {
            let file = &one.place.file_path;
            !self.changed.contains(file) && has_python_ending(file) == is_python
        });
        let is_sure = uses.iter().any(|one| !one.by_name);
        if is_sure {
            uses.retain(|one| !one.by_name);
        }
        let mut places: Vec<String> =
            uses.iter().map(|MemberUse { place, .. }| place.to_string()).collect();
        if is_python && !is_sure {
            places.extend(self.reads_in_changed_files(name)?);
        }
        let reason = if is_sure { Reason::Used } else { Reason::NameFits };
        Ok((!places.is_empty()).then(|| Doubt { places, is_cut, ..Doubt::new(reason) }))
    }

    fn reads_in_changed_files(&self, name: &str) -> rusqlite::Result<Vec<String>> {
        let files = list(self.changed.iter().filter(|file| has_python_ending(file)));
        let sql = include_str!("reads_in_files.sql");
        let found = rows(self.now.db, sql, (files, name), |row| {
            Ok(Place { file_path: row.get(0)?, line_start: row.get(1)? })
        })?;
        Ok(found.iter().filter(|place| !self.said.contains(place)).map(Place::to_string).collect())
    }

    fn doubt_of_lists(&self, declaration: &Declaration) -> Result<Option<Doubt>, Problem> {
        let Declaration { file_path, name, .. } = declaration;
        let lists = RulesOfLists(self.config);
        let refused = |reason: String| Problem::Refusal(Refusal(reason));
        let doubt = lists.doubt(self.before.db, file_path, name).map_err(refused)?;
        // That others can install it is no use in this project, nor is one in its own file.
        let is_other = |doubt: &codemap_impact::Doubt| {
            !matches!(&*doubt.why, "in_public_package" | "only_in_own_file")
        };
        let Some(doubt) = doubt.filter(is_other) else {
            return Ok(None);
        };
        let is_run_by_tool = matches!(&*doubt.why, "called_from_outside" | "file_not_imported");
        let mut place = doubt.seen_at;
        if place.is_none() && is_run_by_tool {
            place = who_names_file(self.before.db, self.config, file_path).map_err(refused)?;
        }
        // Where the removed code stood says nothing.
        let place =
            place.filter(|place| place.rsplit_once(':').is_none_or(|(file, _)| file != file_path));
        let places = place.into_iter().collect();
        Ok(Some(Doubt { why: Some(doubt.why), places, ..Doubt::new(Reason::Lists) }))
    }
}

fn asked_of(declaration: &Declaration) -> Asked<'_> {
    let class = declaration.is_member.then(|| declaration.name.split('.').next()).flatten();
    Asked { name: &declaration.name_in_owner, class }
}

impl MayBeUsed {
    /// `` `App.options`: only the name fits in `app/run.py:3` and 2 more ``
    pub(super) fn describe(&self) -> String {
        let who = self.who.as_deref().unwrap_or_default();
        let decorator = code(&format!("@{who}"));
        let (reason, place) = match self.reason {
            Reason::Used => ("used on an object of its class".to_owned(), " in "),
            Reason::NameFits => ("only the name fits".to_owned(), " in "),
            Reason::AskedByName => ("a text may be its name, as for `getattr`,".to_owned(), " in "),
            Reason::Language => ("Python calls it by itself".to_owned(), ", see "),
            Reason::Convention => ("a package may ask for a name like this".to_owned(), ", see "),
            Reason::Decorator => (format!("the decorator {decorator} got it"), ", see "),
            Reason::ClassDecorator => {
                (format!("the decorator {decorator} gets its class"), ", see ")
            }
            Reason::BaseClass => {
                (format!("its class extends {}, which isn't in the project", code(who)), ", see ")
            }
            Reason::Lists => self.reason_of_lists(),
        };
        let more = match (self.more_places, self.is_cut) {
            (0, _) => String::new(),
            (more, false) => format!(" and {more} more"),
            (more, true) => format!(" and more than {more} more"),
        };
        let places: Vec<String> = self.places.iter().map(|place| code(place)).collect();
        let places = match &places[..] {
            [] => String::new(),
            places => format!("{place}{}{more}", places.join(", ")),
        };
        format!("{}: {reason}{places}", code(&self.removed.name))
    }

    fn reason_of_lists(&self) -> (String, &'static str) {
        let why = self.why.as_deref().unwrap_or_default();
        let (reason, place) = match why {
            "called_by_test_tool" => ("a test tool may find it by its name", ", see "),
            "called_from_outside" => ("a tool may ask for it by its name", ", see "),
            "file_not_imported" => {
                ("nothing imports its file, so something else may load it", ", see ")
            }
            "has_decorator" => ("a decorator got it", ", see "),
            "named_in_text" => ("a text names it or its file", " in "),
            "registered_by_base" => ("its base class may keep a list of its classes", ", see "),
            why => return (format!("something else may use it (`{why}`)"), ", see "),
        };
        (reason.to_owned(), place)
    }
}
