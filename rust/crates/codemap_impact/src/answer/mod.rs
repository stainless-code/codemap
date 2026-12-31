//! Puts the answer of `impact` together from the walk and from what it left open.

mod enum_member;
pub(crate) mod go;
pub(crate) mod groups;
mod member;
pub(crate) mod notes;
mod package;
pub(crate) mod python;
mod reach;
mod text;
mod type_member;
mod unfollowed;

use std::cmp::Reverse;

use codemap_mentions::note_about_builds;
use codemap_modules::load_patterns::PatternLoads;
use codemap_project::Config;
use codemap_text::locale_compare;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

use crate::affected::{name_places, possible_loads_of};
use crate::by_framework::offered_by_nuxt;
use crate::conditions::conditional_imports_of;
use crate::coverage::ResolutionCoverage;
use crate::folders::{FOLDERS_NAMED, group_by_folder};
use crate::left_out::left_out_note;
use crate::line_code::{CodeReader, LeftOut};
use crate::open_importers::OpenImporters;
use crate::place::Place;
use crate::possible_calls::{
    NotChecked, OpenCalls, PossibleCalls, find_possible_calls, find_unread_imports,
};
use crate::properties::{PropertyUses, Wanted, find_property_uses};
use crate::sql::{has_rows, is_false, is_zero, json, rows as read_rows};
use crate::still_named::StillNamed;
use crate::subtypes::find_unresolved_subtypes;
use crate::target_kind::{NoFunction, PropertyKind, read_no_function};
use crate::test_files::find_test_files;
use crate::unused_lists::{UnusedLists, find_doubt};
use crate::uses_as_type::{find_uses_as_type, is_member_of_type};
use crate::walk::{
    Backend, BaseMember, CallerWalk, Direction, Directions, Edge, Kind, SkippedBackend, Target,
    Termination, UseAt, Via, WalkOptions, WalkedImpact, WalkedNode, count_kinds, defining_files,
    not_defined, walk_impact,
};
use crate::{Problem, in_snapshot};
use groups::{DirectRows, Group, group_of};
use reach::Reach;

const DEFAULT_SHOWN: usize = 50;
/// The counts are of all rows, so the walk goes on when the list is full.
const WALKED_AT_LEAST: usize = 500;
/// So few direct callers need no overview by folder.
const FEW_ROWS: usize = 10;
pub(crate) const LINES_NAMED: usize = 5;

/// What to ask. All but the target can stay as it is.
#[derive(Clone, Copy, Debug, Default)]
pub struct ImpactQuestion<'a> {
    /// `save`, `Store.save`, `src/store.ts`, or a package such as `zod`. With
    /// `npm:zod`, nothing else is meant.
    pub target: &'a str,
    /// Only the definition in this file or folder.
    pub in_path: Option<&'a str>,
    pub direction: Directions,
    pub via: Via,
    /// How many steps, without a limit for `0`. The default is 3.
    pub depth: Option<u32>,
    /// How many rows to list. The default is 50.
    pub limit: Option<usize>,
    /// Leaves out what only calls an interface or a base class.
    pub skip_via_base: bool,
    /// No rows, only the counts.
    pub is_summary: bool,
    /// What `Freshness` of the index warns of.
    pub index_warning: Option<&'a str>,
    /// Asked about names in Python that nothing uses.
    pub lists: Option<&'a dyn UnusedLists>,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "ImpactAnswer")]
pub struct Impact {
    pub answer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub folders: Vec<Folder>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more_folders: Option<MoreFolders>,
    pub target: Target,
    pub direction: Directions,
    pub via: &'static [Backend],
    pub depth_limit: u32,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped_backends: Vec<SkippedBackend>,
    /// Members of interfaces and base classes that the target stands in for.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub base_members: Vec<BaseMember>,
    pub matches: Vec<ImpactMatch>,
    pub summary: Summary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub possible_calls: Option<PossibleCalls>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_checked: Option<NotChecked>,
    /// Only if nothing calls or uses the target.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub still_named: Option<StillNamed>,
}

/// A folder with direct callers.
#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "CallerFolder")]
pub struct Folder {
    pub folder: String,
    #[serde(flatten)]
    pub callers: Callers,
}

/// The folders that `folders` leaves out.
#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
#[schemars(rename = "MoreCallerFolders")]
pub struct MoreFolders {
    pub folders: usize,
    #[serde(flatten)]
    pub callers: Callers,
}

/// How many direct callers there are.
#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
#[schemars(rename = "CallerCount")]
pub struct Callers {
    pub direct: usize,
    #[serde(skip_serializing_if = "is_zero")]
    pub uncertain: usize,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[expect(clippy::struct_excessive_bools, reason = "marks of a row in JSON")]
pub struct ImpactMatch {
    pub depth: u32,
    pub direction: Direction,
    pub edge: Edge,
    pub kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub file_path: String,
    /// Where it is defined. For a use, where that is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_start: Option<u32>,
    #[serde(skip_serializing_if = "is_false")]
    pub via_base: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub by_name: bool,
    /// A use without a call that only names a type: `shop: Shop`.
    #[serde(skip_serializing_if = "is_false")]
    pub as_type: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub not_followed: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub call_lines: Vec<u32>,
    /// If there is more than one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calls: Option<usize>,
    /// The code of the first call.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call: Option<String>,
    /// The code of a use.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "ImpactSummary")]
pub struct Summary {
    pub nodes: usize,
    pub max_depth_reached: u32,
    pub by_kind: IndexMap<Kind, usize>,
    pub terminated_by: Termination,
    /// Uses of a property.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uses: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uses_by_name: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uses_without_call: Option<usize>,
    /// How many of these only name a type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uses_as_type: Option<usize>,
}

/// What calls the targets although no code of the project names them.
fn called_by_itself(
    db: &Connection,
    project: Option<&Config>,
    targets: &[i64],
    callers: &mut CallerWalk,
) -> Result<Option<String>, Problem> {
    go::add_texts(db, project, targets, callers)?;
    callers.open.asked_by_name = python::asked_by_name(db, targets)?;
    let by_python = python::calls_by_itself(db, targets)?;
    Ok(by_python.or(go::called_from_outside(db, targets)?))
}

/// Who calls or uses the target, what it calls, and what is behind that.
///
/// Without `project`, the answer shows no code and doesn't say which files
/// aren't read.
pub fn find_impact(
    db: &Connection,
    project: Option<&Config>,
    question: &ImpactQuestion,
) -> Result<Impact, Problem> {
    in_snapshot(db, || {
        if let Some(impact) = enum_member::answer(db, project, question)? {
            return Ok(impact);
        }
        if let Some(impact) = type_member::answer(db, project, question)? {
            return Ok(impact);
        }
        if let Some(impact) = package::answer(db, project, question)? {
            return Ok(impact);
        }
        match unfollowed::answer(db, project, question)? {
            Some(impact) => Ok(impact),
            None => answer(db, project, question),
        }
    })
}

const LABELS: &str = "
  SELECT ifnull(s.parent_name || '.', '') || s.name AS label
  FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value
  WHERE s.name = ?
  GROUP BY label
  ORDER BY MIN(s.parent_name IS NOT NULL), MIN(s.line_start)";

fn answer(
    db: &Connection,
    project: Option<&Config>,
    question: &ImpactQuestion,
) -> Result<Impact, Problem> {
    let limit = question.limit.unwrap_or(DEFAULT_SHOWN);
    let most = limit.max(WALKED_AT_LEAST);
    let files_in = |path| defining_files(db, project, question.target, path);
    let files = question.in_path.map(files_in).transpose()?.flatten();
    let options = WalkOptions {
        target: question.target,
        direction: question.direction,
        via: question.via,
        depth: question.depth,
        limit: Some(most),
        skip_via_base: question.skip_via_base,
        files,
    };
    let (mut walk, mut callers) = walk_impact(db, &options)?;
    let mut rows = std::mem::take(&mut walk.matches);
    let target = &walk.target;
    if target.kind == Kind::Symbol && rows.is_empty() && target.matched_in.is_empty() {
        return Err(not_defined(db, project, &[&target.name])?);
    }
    let target_ids: Vec<_> =
        callers.iter().flat_map(|callers| callers.file_of_target.keys().copied()).collect();
    let is_open_property = target.property_kind.is_some() && !target.is_private;
    let property_uses = (callers.is_some() && is_open_property)
        .then(|| find_property_uses(db, Wanted::Ids(&target_ids), most, &places_of_calls(&rows)))
        .transpose()?;
    let is_graph_broken = rows.is_empty() && walk.warning.is_some();
    let has_no_caller = callers.is_some() && DirectRows::among(&rows).callers() == 0;
    let no_function = if has_no_caller { read_no_function(db, &target_ids)? } else { None };
    let is_indexed = target.kind == Kind::Symbol
        || has_rows(db, "SELECT 1 FROM files WHERE path = ?", [&target.name])?;

    let found = Checked {
        no_function: &no_function,
        property_uses: &property_uses,
        gaps: question.index_warning.map(notes::outdated_index_note).into_iter().collect(),
    };
    let mut doubts = match &mut callers {
        Some(callers) => check_with_gaps(db, project, &walk, &rows, callers, found)?,
        None => check_importers(db, project, &walk, &rows, is_indexed, found.gaps)?,
    };

    let mut uses = std::mem::take(&mut doubts.uses);
    add_uses_as_type(db, &target_ids, no_function.as_ref(), &rows, &mut uses)?;
    if uses.is_empty() && has_no_use(&rows, no_function.as_ref()) {
        doubts.ask_lists(db, question.lists, &target_ids)?;
    }
    doubts.ask_templates(db, project, &target_ids, property_uses.is_some())?;
    let summary = summarize(&walk, &rows, &uses, property_uses.is_some(), doubts.terminated_by);
    let is_sure = is_indexed && !is_graph_broken && doubts.of_target.is_empty() && uses.is_empty();
    rows.extend(uses);
    let tests = find_test_files(db, rows.iter().map(|row| &*row.file_path))?;
    sort_nearest_first(&mut rows, &walk.target, &tests);
    let shown = if question.is_summary { Vec::new() } else { nearest_rows(&rows, limit) };
    let (matches, left_out) = with_code(db, project, &shown)?;
    let direct = DirectRows::among(&rows);
    let has_uses = no_function.as_ref().is_some_and(|found| !found.uses.is_empty())
        || direct.callers() > 0
        || !direct.of(Group::Uses).is_empty();
    let still_named =
        if has_uses { None } else { find_still_named(db, &walk, &target_ids, &doubts)? };
    let reach = Reach {
        walk: &walk,
        rows: &rows,
        direct: &direct,
        tests: &tests,
        callers: callers.as_ref(),
        is_indexed,
        is_sure,
        not_checked: doubts.not_checked.as_ref(),
        no_function: no_function.as_ref(),
        still_named: still_named.as_ref(),
        are_uses_cut: property_uses.as_ref().is_some_and(|found| found.is_cut),
    };
    doubts.notes.extend(namesakes_notes(db, &walk.target, &target_ids, question)?);
    let mut answer = reach.describe();
    if !question.is_summary && shown.len() < rows.len() {
        let cut = describe_cut(shown.len(), rows.len(), doubts.terminated_by);
        answer = format!("{answer} {cut}");
    }
    let (folders, more_folders) = count_folders(&direct);
    doubts.warnings.extend(walk.warning);
    doubts.notes.extend(notes::left_out_code_notes(&left_out));
    Ok(Impact {
        answer,
        warning: joined(&doubts.warnings),
        note: joined(&doubts.notes),
        folders,
        more_folders,
        target: walk.target,
        direction: walk.direction,
        via: walk.via,
        depth_limit: walk.depth_limit,
        skipped_backends: walk.skipped_backends.into_iter().collect(),
        base_members: walk.base_members,
        matches,
        summary,
        possible_calls: doubts.possible_calls,
        not_checked: doubts.not_checked,
        still_named,
    })
}

fn has_no_use(rows: &[WalkedNode], no_function: Option<&NoFunction>) -> bool {
    rows.iter().all(|row| row.direction == Direction::Down)
        && no_function.is_none_or(|found| found.uses.is_empty())
}

fn joined(texts: &[String]) -> Option<String> {
    (!texts.is_empty()).then(|| texts.join(" "))
}

/// For a target that nothing calls or uses.
fn find_still_named(
    db: &Connection,
    walk: &WalkedImpact,
    target_ids: &[i64],
    doubts: &Doubts,
) -> rusqlite::Result<Option<StillNamed>> {
    if walk.direction == Directions::Down || walk.target.property_kind.is_some() {
        return Ok(None);
    }
    let outside = doubts.not_checked.iter().flat_map(|open| &open.outside_callers);
    let said: Vec<_> = outside.filter_map(|one| one.place.as_deref()).collect();
    StillNamed::find(db, target_ids, &said)
}

/// What else has the name, and what the name means.
fn namesakes_notes(
    db: &Connection,
    target: &Target,
    target_ids: &[i64],
    question: &ImpactQuestion,
) -> rusqlite::Result<Vec<String>> {
    let labels: Vec<String> =
        read_rows(db, LABELS, [&json(target_ids), &target.name], |row| row.get(0))?;
    let member = labels.iter().find(|label| label.contains('.') && target.matched_in.len() == 1);
    let own = member.filter(|_| labels.len() > 1).map(|member| {
        let labels: Vec<_> = labels.iter().map(|label| format!("`{label}`")).collect();
        format!(
            "{} has {}, and this covers all of them. `impact {member}` asks for that one alone.",
            target.matched_in[0],
            labels.join(" and ")
        )
    });
    let unfollowed = unfollowed::namesakes_note(db, target, question)?;
    let package = package::namesake_note(db, question.target)?;
    Ok([own, unfollowed, package].into_iter().flatten().collect())
}

/// What to do for the other rows.
fn describe_cut(shown: usize, all: usize, terminated_by: Termination) -> String {
    if terminated_by == Termination::Limit {
        format!("Shown: the nearest {shown} of at least {all} rows, a higher `limit` shows more.")
    } else {
        format!("Shown: the nearest {shown} of {all} rows, `limit` {all} shows all.")
    }
}

/// The lines of the direct callers. They aren't uses of a property as well.
fn places_of_calls(rows: &[WalkedNode]) -> FxHashSet<Place> {
    let mut places = FxHashSet::default();
    for row in rows.iter().filter(|row| row.depth == 1 && row.edge != Edge::CreatedBy) {
        let lines = row.calls.iter().flat_map(|calls| &calls.lines);
        places.extend(
            lines.map(|line| Place { file_path: row.file_path.clone(), line_start: *line }),
        );
    }
    places
}

fn summarize(
    walk: &WalkedImpact,
    rows: &[WalkedNode],
    uses: &[WalkedNode],
    are_of_property: bool,
    terminated_by: Termination,
) -> Summary {
    let summary = Summary {
        nodes: rows.len(),
        max_depth_reached: walk.max_depth_reached,
        by_kind: count_kinds(rows),
        terminated_by,
        uses: None,
        uses_by_name: None,
        uses_without_call: None,
        uses_as_type: None,
    };
    if uses.is_empty() {
        return summary;
    }
    let nodes = rows.len() + uses.len();
    let by_name = uses.iter().filter(|row| row.by_name).count();
    let as_type = uses.iter().filter(|row| row.is_type()).count();
    Summary {
        nodes,
        max_depth_reached: walk.max_depth_reached.max(1),
        by_kind: IndexMap::from([(Kind::Symbol, nodes)]),
        uses: are_of_property.then_some(uses.len()),
        uses_by_name: are_of_property.then_some(by_name),
        uses_without_call: (!are_of_property).then_some(uses.len()),
        uses_as_type: (as_type > 0).then_some(as_type),
        ..summary
    }
}

/// What could be missing in the answer.
struct Doubts {
    uses: Vec<WalkedNode>,
    /// Those that are about the target, not about what is behind it.
    of_target: Vec<String>,
    warnings: Vec<String>,
    notes: Vec<String>,
    terminated_by: Termination,
    possible_calls: Option<PossibleCalls>,
    not_checked: Option<NotChecked>,
}

impl Doubts {
    /// Reading them takes longer than the rest of the answer, so only if nothing is open.
    fn ask_templates(
        &mut self,
        db: &Connection,
        project: Option<&Config>,
        target_ids: &[i64],
        is_property: bool,
    ) -> Result<(), Problem> {
        if target_ids.is_empty() || !self.of_target.is_empty() {
            return Ok(());
        }
        let missing = if is_property { "other use" } else { "missing caller" };
        let asked = python::asked_by_template(db, project, target_ids)?;
        let Some(asked) = asked else { return Ok(()) };
        let facts = [notes::asked_by_name(&asked)];
        self.notes.insert(0, notes::unchecked_note(&facts, false, missing));
        self.of_target.extend(facts);
        if self.terminated_by == Termination::Exhausted {
            self.terminated_by = Termination::NotEverythingChecked;
        }
        self.not_checked.get_or_insert_default().asked_by_name.push(asked);
        Ok(())
    }

    /// For a target without a known use.
    fn ask_lists(
        &mut self,
        db: &Connection,
        lists: Option<&dyn UnusedLists>,
        target_ids: &[i64],
    ) -> Result<(), Problem> {
        let Some(lists) = lists.filter(|_| self.of_target.is_empty()) else { return Ok(()) };
        let Some(outside) = find_doubt(db, lists, target_ids)? else { return Ok(()) };
        let facts = [outside.sentence()];
        self.notes.insert(0, notes::unchecked_note(&facts, false, "use"));
        self.of_target.extend(facts);
        if self.terminated_by == Termination::Exhausted {
            self.terminated_by = Termination::NotEverythingChecked;
        }
        self.not_checked.get_or_insert_default().outside_callers.push(outside);
        Ok(())
    }
}

/// What is known when the callers are checked.
struct Checked<'a> {
    no_function: &'a Option<NoFunction>,
    property_uses: &'a Option<PropertyUses>,
    gaps: Vec<String>,
}

/// Also what is about the class, if a constructor is asked for.
fn unchecked_facts(
    name: &str,
    open: &OpenCalls,
    not_checked: &NotChecked,
    created_by: &[(&str, &str)],
) -> Vec<String> {
    let mut names = IndexSet::from([name.to_owned()]);
    names.extend(open.names_of_target());
    let facts = |name: &String| notes::unchecked_of_target(name, not_checked, created_by);
    names.iter().flat_map(facts).collect::<IndexSet<_>>().into_iter().collect()
}

/// For a constant, a type or an enum, which has no callers.
fn check_uses(
    db: &Connection,
    walk: &WalkedImpact,
    callers: &CallerWalk,
    gaps: Vec<String>,
) -> rusqlite::Result<Doubts> {
    let WalkedImpact { target, terminated_by, .. } = walk;
    let ids: Vec<_> = callers.file_of_target.keys().copied().collect();
    let not_checked = find_unread_imports(db, &target.name, &ids)?;
    let unread = not_checked.as_ref().map(|found| notes::unread_uses_note(&target.name, found));
    Ok(Doubts {
        uses: Vec::new(),
        of_target: Vec::new(),
        warnings: Vec::new(),
        notes: unread.into_iter().chain(gaps).collect(),
        terminated_by: if not_checked.is_some() && *terminated_by == Termination::Exhausted {
            Termination::NotEverythingChecked
        } else {
            *terminated_by
        },
        possible_calls: None,
        not_checked,
    })
}

/// Also what is missing in the index.
fn check_with_gaps(
    db: &Connection,
    project: Option<&Config>,
    walk: &WalkedImpact,
    rows: &[WalkedNode],
    callers: &mut CallerWalk,
    mut found: Checked,
) -> Result<Doubts, Problem> {
    if let Some(project) = project {
        found.gaps.extend(left_out_note(db, project, "so calls in them are missing")?);
    }
    let target_ids: Vec<_> = callers.file_of_target.keys().copied().collect();
    found.gaps.extend(called_by_itself(db, project, &target_ids, callers)?);
    if !rows.is_empty() {
        let of_types = project.and_then(|project| go::subtypes_of_builds(project, walk, rows));
        found.gaps.extend(match of_types {
            Some(note) => Some(note),
            None => go::with_other_versions(db, &target_ids)?,
        });
    }
    if !rows.is_empty() {
        found.gaps.extend(unfollowed_callers_note(db, &walk.target.matched_in)?);
    }
    check_callers(db, walk, rows, callers, found)
}

fn check_callers(
    db: &Connection,
    walk: &WalkedImpact,
    rows: &[WalkedNode],
    callers: &mut CallerWalk,
    Checked { no_function, property_uses, gaps }: Checked,
) -> Result<Doubts, Problem> {
    let WalkedImpact { target, terminated_by, .. } = walk;
    let terminated_by = *terminated_by;
    if no_function.as_ref().is_some_and(|found| !found.may_hold_function) {
        return Ok(check_uses(db, walk, callers, gaps)?);
    }
    let name = &target.name;
    let is_open = terminated_by == Termination::Exhausted;
    let own_classes = callers.open.classes_of_target();
    callers.open.has_certain_caller |=
        property_uses.as_ref().is_some_and(|found| !found.uses.is_empty());
    let found = find_possible_calls(db, &mut callers.open, !is_open)?;
    let may_miss_one = found.possible_calls.is_some() || rows.iter().any(|row| row.not_followed);
    let direct = found.possible_calls.as_ref().map_or(0, |calls| calls.direct);

    let mut unread = Vec::new();
    unread.extend(callers.has_skipped_bases.then(|| notes::SKIPPED_BASES.to_owned()));
    let by_itself = found.may_be_imported_by_itself;
    unread.extend(by_itself.then(|| notes::imported_by_itself_note(name)));
    unread.extend(target.is_private.then(|| notes::private_property_note(target)));
    unread.extend(notes::private_namesakes_note(target));
    if let Some(property_uses) = property_uses {
        unread.extend(notes::uses_of_others_note(name, property_uses));
        let is_property = target.property_kind == Some(PropertyKind::Property);
        unread.extend(is_property.then(|| notes::object_keys_note(name)));
    }
    unread.extend(gaps);

    let warnings =
        found.possible_calls.as_ref().map_or_else(Vec::new, notes::missing_callers_warnings);
    let mut created_by = Vec::new();
    for row in rows.iter().filter(|row| row.depth == 1) {
        let caller = (row.name.as_deref().unwrap_or_default(), &*row.file_path);
        if !(own_classes.contains(&(caller.0.to_owned(), caller.1.to_owned()))
            && is_class(db, row.symbol_id)?)
        {
            created_by.push(caller);
        }
    }
    let unchecked = found.not_checked.as_ref().map_or_else(Vec::new, |not_checked| {
        unchecked_facts(name, &callers.open, not_checked, &created_by)
    });
    let target_ids: Vec<_> = callers.file_of_target.keys().copied().collect();
    let unresolved = find_unresolved_subtypes(db, name, &target_ids)?;

    let has_open_ends = found.not_checked.is_some()
        || property_uses.is_some()
        || !found.uses.is_empty()
        || !unread.is_empty();
    let terminated_by = if property_uses.as_ref().is_some_and(|found| found.is_cut) {
        Termination::Limit
    } else if is_open && may_miss_one {
        Termination::CallersMayBeMissing
    } else if is_open && has_open_ends {
        Termination::NotEverythingChecked
    } else {
        terminated_by
    };
    let uses = match property_uses {
        Some(property_uses) => property_uses
            .uses
            .iter()
            .map(|one| row_of_use(one.place.clone(), one.column_start, name.clone(), one.by_name))
            .collect(),
        None => found
            .uses
            .into_iter()
            .map(|one| {
                let by_name = callers.ids_from_object.contains(&one.symbol_id);
                row_of_use(one.place, one.column_start, one.name, by_name)
            })
            .collect(),
    };
    let mut of_target = if direct > 0 { warnings.clone() } else { Vec::new() };
    of_target.extend_from_slice(&unchecked);
    of_target.extend_from_slice(&unread);
    let mut notes = Vec::new();
    if !unchecked.is_empty() {
        let missing = match property_uses {
            None => "missing caller",
            Some(found) if found.uses.is_empty() => "use of it",
            Some(_) => "other use",
        };
        notes.push(notes::unchecked_note(&unchecked, direct > 0, missing));
    }
    notes.extend(unread);
    notes.extend(notes::unresolved_subtypes_note(name, &unresolved));
    Ok(Doubts {
        uses,
        of_target,
        warnings,
        notes,
        terminated_by,
        possible_calls: found.possible_calls,
        not_checked: found.not_checked,
    })
}

/// Those of a constant or a type are in `no_function`, with all others. They hide no
/// caller, so what is known about the callers stays as sure as it was.
fn add_uses_as_type(
    db: &Connection,
    target_ids: &[i64],
    no_function: Option<&NoFunction>,
    rows: &[WalkedNode],
    uses: &mut Vec<WalkedNode>,
) -> rusqlite::Result<()> {
    if no_function.is_some_and(|found| !found.may_hold_function) {
        return Ok(());
    }
    let mut known = places_of_calls(rows);
    for row in uses.iter_mut() {
        let (Some(line_start), Some(at)) = (row.line_start, &mut row.used_at) else { continue };
        let place = Place { file_path: row.file_path.clone(), line_start };
        at.as_type = is_member_of_type(db, &place, at.column_start)?;
        known.insert(place);
    }
    uses.extend(find_uses_as_type(db, target_ids, &known)?);
    Ok(())
}

fn is_class(db: &Connection, symbol_id: Option<i64>) -> rusqlite::Result<bool> {
    has_rows(db, "SELECT 1 FROM symbols WHERE id = ? AND kind = 'class'", [symbol_id])
}

fn row_of_use(place: Place, column_start: u32, name: String, by_name: bool) -> WalkedNode {
    WalkedNode {
        line_start: Some(place.line_start),
        by_name,
        used_at: Some(UseAt { column_start, name, as_type: false }),
        ..WalkedNode::new(1, Direction::Up, Edge::UsedBy, Kind::Symbol, place.file_path)
    }
}

fn unfollowed_callers_note(
    db: &Connection,
    defined_in: &[String],
) -> rusqlite::Result<Option<String>> {
    let Some(file) = defined_in.first() else { return Ok(None) };
    let coverage = ResolutionCoverage::read(db, file)?;
    let broken = coverage.filter(|coverage| coverage.graph_empty_warning().is_some());
    Ok(broken.map(|coverage| {
        let imports = coverage.unresolved + coverage.not_indexed;
        notes::unfollowed_imports_note("A caller", imports, &coverage)
    }))
}

fn check_importers(
    db: &Connection,
    project: Option<&Config>,
    walk: &WalkedImpact,
    rows: &[WalkedNode],
    is_indexed: bool,
    gaps: Vec<String>,
) -> rusqlite::Result<Doubts> {
    let is_asked =
        walk.target.kind == Kind::File && walk.direction != Directions::Down && is_indexed;
    let coverage = if is_asked { ResolutionCoverage::read(db, &walk.target.name)? } else { None };
    let open = match project.filter(|_| is_asked) {
        Some(project) => {
            OpenImporters::of(db, &codemap_index::modules(project), &walk.target.name)?
        }
        None => None,
    };
    let mut notes = gaps;
    if let Some(project) = project.filter(|_| walk.target.kind == Kind::File && !rows.is_empty()) {
        let linked = rows.iter().map(|row| &*row.file_path);
        notes.extend(note_about_builds(project, std::iter::once(&*walk.target.name).chain(linked)));
    }
    notes.extend(open.as_ref().map(ToString::to_string));
    if let Some(coverage) = coverage.filter(|coverage| coverage.unresolved > 0) {
        let imports = coverage.unresolved;
        notes.push(notes::unfollowed_imports_note("An importer", imports, &coverage));
    }
    if walk.target.kind == Kind::File && walk.direction != Directions::Down {
        let file = walk.target.matched_in.first().unwrap_or(&walk.target.name);
        let loads = possible_loads_of(db, &PatternLoads::read(db)?, &[file])?;
        if !loads.is_empty() {
            notes.push(format!(
                "{} may load this file too, by a name that is only known when the code runs.",
                name_places(&loads)
            ));
        }
        if offered_by_nuxt(db, &[file])?.is_some() {
            notes.push(notes::OFFERED_BY_NUXT.to_owned());
        }
        let imports = conditional_imports_of(db, std::slice::from_ref(file))?;
        notes.extend(notes::conditional_importers_note(&imports));
    }
    Ok(Doubts {
        uses: Vec::new(),
        of_target: notes.clone(),
        warnings: Vec::new(),
        notes,
        terminated_by: if open.is_some() && walk.terminated_by == Termination::Exhausted {
            Termination::NotEverythingChecked
        } else {
            walk.terminated_by
        },
        possible_calls: None,
        not_checked: open.map(NotChecked::of_file),
    })
}

/// Near rows before far ones, callers before callees, certain ones before
/// others, code before tests, and files near the target first.
fn sort_nearest_first(rows: &mut Vec<WalkedNode>, target: &Target, tests: &FxHashSet<String>) {
    let folders_in_common = |file: &str| {
        let common = |target: &String| {
            let same = file.split('/').zip(target.split('/')).take_while(|(a, b)| a == b);
            same.count()
        };
        target.matched_in.iter().map(common).max().unwrap_or(0)
    };
    let mut keyed: Vec<_> = std::mem::take(rows)
        .into_iter()
        .map(|row| {
            let key = (
                row.depth,
                row.direction == Direction::Down,
                rank_of(&row),
                row.uncertainty(),
                tests.contains(&row.file_path),
                Reverse(folders_in_common(&row.file_path)),
            );
            (key, row)
        })
        .collect();
    let first_line = |row: &WalkedNode| match &row.calls {
        Some(calls) => calls.lines[0],
        None => row.used_at.as_ref().and(row.line_start).unwrap_or(0),
    };
    keyed.sort_by(|(a_key, a), (b_key, b)| {
        let name = |row: &WalkedNode| row.name.clone().unwrap_or_default();
        a_key
            .cmp(b_key)
            .then_with(|| locale_compare(&a.file_path, &b.file_path))
            .then_with(|| first_line(a).cmp(&first_line(b)))
            .then_with(|| locale_compare(&name(a), &name(b)))
    });
    rows.extend(keyed.into_iter().map(|(_, row)| row));
}

fn rank_of(row: &WalkedNode) -> u8 {
    match group_of(row.edge) {
        Group::Holders => 1,
        Group::Subtypes => 2,
        Group::Uses => 3 + u8::from(row.is_type()),
        _ => 0,
    }
}

/// If not all fit, callers go before uses, and those before callees.
fn nearest_rows(rows: &[WalkedNode], limit: usize) -> Vec<&WalkedNode> {
    if rows.len() <= limit {
        return rows.iter().collect();
    }
    let indexes = 0..rows.len();
    let (uses, mut others): (Vec<_>, Vec<_>) =
        indexes.partition(|index| rows[*index].used_at.is_some());
    others.truncate(limit);
    let (up, down): (Vec<_>, Vec<_>) =
        others.into_iter().partition(|index| rows[*index].direction == Direction::Up);
    let mut kept: Vec<_> = up.into_iter().chain(uses).chain(down).take(limit).collect();
    kept.sort_unstable();
    kept.into_iter().map(|index| &rows[index]).collect()
}

fn count_folders(direct: &DirectRows) -> (Vec<Folder>, Option<MoreFolders>) {
    let groups = [Group::Certain, Group::ViaBase, Group::ByName, Group::Importers];
    folders_of(&groups.iter().flat_map(|group| direct.of(*group)).copied().collect::<Vec<_>>())
}

fn folders_of(all: &[&WalkedNode]) -> (Vec<Folder>, Option<MoreFolders>) {
    if all.len() <= FEW_ROWS {
        return (Vec::new(), None);
    }
    let mut folders = group_by_folder(all, |row| &row.file_path);
    let others = folders.split_off(folders.len().min(FOLDERS_NAMED));
    let folders = folders
        .into_iter()
        .map(|(folder, inside)| Folder { folder, callers: count_callers(&inside) })
        .collect();
    let more = (!others.is_empty()).then(|| {
        let inside: Vec<_> = others.iter().flat_map(|(_, inside)| inside).copied().collect();
        MoreFolders { folders: others.len(), callers: count_callers(&inside) }
    });
    (folders, more)
}

fn count_callers(rows: &[&WalkedNode]) -> Callers {
    let is_uncertain =
        |row: &&&WalkedNode| matches!(row.edge, Edge::CalledViaBase | Edge::CalledByName);
    let uncertain = rows.iter().filter(is_uncertain).count();
    Callers { direct: rows.len() - uncertain, uncertain }
}

/// The rows as the answer shows them, and the files whose code couldn't be read.
type Shown = (Vec<ImpactMatch>, Vec<(String, LeftOut)>);

fn with_code(
    db: &Connection,
    project: Option<&Config>,
    rows: &[&WalkedNode],
) -> rusqlite::Result<Shown> {
    let has_code =
        |row: &&&WalkedNode| row.depth == 1 && (row.calls.is_some() || row.used_at.is_some());
    let direct: Vec<_> = rows.iter().filter(has_code).map(|row| &*row.file_path).collect();
    let mut reader = match project {
        Some(project) if !direct.is_empty() => {
            Some(CodeReader::open(db, &project.root, direct.into_iter())?)
        }
        _ => None,
    };
    let mut left_out: IndexMap<String, LeftOut> = IndexMap::new();
    let mut read = |file: &str, line, column, name: &str| match reader
        .as_mut()?
        .read(file, line, column, name)
    {
        Ok(code) => Some(code),
        Err(why) => {
            left_out.insert(file.to_owned(), why);
            None
        }
    };
    let mut matches = Vec::new();
    for row in rows {
        let mut shown = ImpactMatch {
            depth: row.depth,
            direction: row.direction,
            edge: row.edge,
            kind: row.kind,
            name: row.name.clone(),
            file_path: row.file_path.clone(),
            line_start: row.line_start,
            via_base: row.via_base,
            by_name: row.by_name,
            as_type: row.is_type(),
            not_followed: row.not_followed,
            call_lines: Vec::new(),
            calls: None,
            call: None,
            code: None,
        };
        if let Some(UseAt { column_start, name, .. }) = &row.used_at {
            let line = row.line_start.unwrap_or(1);
            shown.code = read(&row.file_path, line, *column_start, name);
        } else if let Some(calls) = row.calls.as_ref().filter(|_| row.depth == 1) {
            let lines: IndexSet<_> = calls.lines.iter().copied().collect();
            shown.call_lines = lines.into_iter().take(LINES_NAMED).collect();
            shown.calls = Some(calls.lines.len()).filter(|calls| *calls > 1);
            let first = &calls.first;
            shown.call =
                read(&first.file_path, first.line_start, first.column_start, &first.callee_name);
        }
        matches.push(shown);
    }
    Ok((matches, left_out.into_iter().collect()))
}
