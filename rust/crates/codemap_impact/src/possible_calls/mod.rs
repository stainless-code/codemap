//! Calls that may reach the functions of an answer, and what nobody can check.

mod importables;
mod keys;
mod names;
mod not_checked;
mod outside_callers;
mod places;
mod through_modules;
mod unknown_holders;
mod unnamed_interfaces;

use indexmap::{IndexMap, IndexSet};
use rusqlite::{Connection, Row};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;
use std::sync::LazyLock;

use crate::languages::Languages;
use crate::module_objects::ModuleObjectSearch;
use crate::place::Place;
use crate::sql::{NOT_CLOSING_TAG, NOT_IMPORT_OR_EXPORT, json, rows};
pub(crate) use importables::{Importable, find_imports_in_components, find_imports_to_no_file};
pub(crate) use not_checked::ModulePassedOn;
pub use not_checked::NotChecked;
pub(crate) use not_checked::{Creator, OwnVersion};
pub use outside_callers::OutsideCaller;
pub(crate) use outside_callers::{Outsider, find_outside_of_class};
pub use places::{PossibleCallPlace, PossibleCalls};

/// A function of an answer whose callers were looked for.
#[derive(Clone, Debug)]
pub(crate) struct WalkStep {
    pub(crate) ids: Vec<i64>,
    pub(crate) is_target: bool,
    pub(crate) name: String,
    /// The class of a member. Empty for a function in an object.
    pub(crate) holder: Option<String>,
    pub(crate) file_path: String,
    pub(crate) is_in_namespace: bool,
    /// It may stand in for the member of a class that isn't known.
    pub(crate) may_replace_others: bool,
}

impl WalkStep {
    fn is_in_object(&self) -> bool {
        self.holder.is_some() || self.is_in_namespace
    }

    /// `Store.save`
    fn label(&self) -> String {
        match self.holder.as_deref() {
            None | Some("") => self.name.clone(),
            Some(holder) => format!("{holder}.{}", self.name),
        }
    }
}

/// Who calls: the function that the call stands in, or its name if no symbol
/// is known.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct CallerNode {
    pub(crate) file_path: String,
    pub(crate) by: Who,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Who {
    Symbol(i64),
    Name(String),
}

impl CallerNode {
    pub(crate) fn new(file_path: &str, symbol_id: Option<i64>, name: &str) -> Self {
        let by = symbol_id.map_or_else(|| Who::Name(name.to_owned()), Who::Symbol);
        Self { file_path: file_path.to_owned(), by }
    }
}

/// `save()` where `save` holds a value that nobody knows.
#[derive(Clone, Debug)]
pub(crate) struct BareCall {
    pub(crate) name: String,
    pub(crate) is_from_object: bool,
}

/// What the walk through the callers left open.
pub(crate) struct OpenCalls<'db> {
    pub(crate) steps: Vec<WalkStep>,
    pub(crate) named_base_members: FxHashSet<i64>,
    /// Constants with the name of the function that is asked for.
    pub(crate) other_variables: FxHashSet<i64>,
    pub(crate) unknown_bare_calls: IndexMap<i64, BareCall>,
    /// Each call, and the function that it may not run any more.
    pub(crate) replaced_calls: IndexMap<i64, i64>,
    pub(crate) calls_of_object_functions: IndexSet<i64>,
    pub(crate) module_objects: ModuleObjectSearch<'db>,
    pub(crate) callers: Callers,
    /// Or a use, for a property.
    pub(crate) has_certain_caller: bool,
    /// The definitions, if a property is asked for. Nobody looks for its callers.
    pub(crate) property: Vec<WalkStep>,
    pub(crate) creators: Vec<Creator>,
    pub(crate) own_versions: Vec<OwnVersion>,
    /// Lines of texts that may mean the target, `{{.Title}}` for a method of Go.
    pub(crate) in_texts: Vec<Place>,
    /// Lines that may ask an object for the target by its name: `getattr(part, "save")`.
    pub(crate) asked_by_name: Option<ModulePassedOn>,
}

impl OpenCalls<'_> {
    /// With the class, if a constructor is asked for.
    pub(crate) fn names_of_target(&self) -> impl Iterator<Item = String> {
        self.steps.iter().filter(|step| step.is_target).map(|step| step.name.clone())
    }

    /// The classes of the target, with their files.
    pub(crate) fn classes_of_target(&self) -> FxHashSet<(String, String)> {
        let targets = self.steps.iter().filter(|step| step.is_target);
        targets.filter_map(|step| Some((step.holder.clone()?, step.file_path.clone()))).collect()
    }
}

/// The callers that an answer already lists.
#[derive(Default)]
pub(crate) struct Callers {
    pub(crate) nodes: FxHashSet<CallerNode>,
    pub(crate) calls: FxHashSet<i64>,
    pub(crate) target_ids: FxHashSet<i64>,
}

impl Callers {
    pub(crate) fn has(&self, node: &CallerNode) -> bool {
        self.nodes.contains(node) || self.is_target(node)
    }

    pub(crate) fn is_target(&self, node: &CallerNode) -> bool {
        matches!(node.by, Who::Symbol(id) if self.target_ids.contains(&id))
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
struct StepCall {
    step: usize,
    call_id: i64,
}

impl StepCall {
    fn read(row: &Row) -> rusqlite::Result<Self> {
        Ok(Self { step: row.get(0)?, call_id: row.get(1)? })
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
struct StepIds<'a> {
    step: usize,
    ids: &'a [i64],
}

/// A line that has to do with a step.
#[derive(Clone, Debug)]
pub(crate) struct StepUse {
    pub(crate) step: usize,
    pub(crate) place: Place,
}

/// A place that takes the function as a value: `onClick={save}`.
#[derive(Clone, Debug)]
pub(crate) struct UseWithoutCall {
    step: usize,
    pub(crate) symbol_id: i64,
    pub(crate) place: Place,
    pub(crate) column_start: u32,
    pub(crate) name: String,
}

pub(crate) struct Found {
    pub(crate) possible_calls: Option<PossibleCalls>,
    pub(crate) not_checked: Option<NotChecked>,
    pub(crate) uses: Vec<UseWithoutCall>,
    pub(crate) may_be_imported_by_itself: bool,
}

/// With `is_list_cut`, only what concerns the target itself is worth the time.
pub(crate) fn find_possible_calls(
    db: &Connection,
    open: &mut OpenCalls,
    is_list_cut: bool,
) -> rusqlite::Result<Found> {
    let steps = &open.steps[..];
    let languages = Languages::of(db, steps.iter().map(|step| &*step.file_path))?;
    let passed_on = find_passed_on(db, steps)?;
    let as_value: Vec<_> = passed_on.iter().filter(|(_, is_jsx)| !is_jsx).collect();
    let mut steps_in_objects: IndexSet<usize> =
        as_value.iter().map(|(found, _)| found.step).collect();
    let in_objects: Vec<_> = step_ids(steps).filter(|one| steps[one.step].is_in_object()).collect();
    steps_in_objects.extend(in_objects.iter().map(|one| one.step));

    let is_asked = |step: &WalkStep| step.is_target || !is_list_cut;
    let ObjectsAround { objects, held } = find_objects_around(db, steps, is_asked)?;
    let importables = importables::find_importables(db, steps, &objects)?;
    let known_uses = passed_on.iter().map(|(found, _)| (found.step, &found.place));
    let through_modules = through_modules::find_uses(
        db,
        &open.module_objects,
        steps,
        is_asked,
        &objects,
        known_uses,
    )?;
    let mut uses_of_names = names::UsesOfNames::find(
        db,
        languages,
        steps_in_objects.iter().map(|step| &steps[*step]),
        &open.unknown_bare_calls,
        &through_modules.references,
        &open.calls_of_object_functions,
    )?;

    let members: Vec<_> = step_ids(steps)
        .filter(|one| steps[one.step].holder.is_some() && !steps[one.step].may_replace_others)
        .collect();
    let mut found_calls = unnamed_interfaces::find_calls_through_unnamed_interfaces(
        db,
        &members,
        &open.named_base_members,
    )?;
    let mut through_keys = keys::find_calls_through_keys(db, &in_objects)?;
    languages.keep_calls(db, &mut through_keys, |found| found.call_id)?;
    found_calls.extend(through_keys);
    found_calls.extend(uses_of_names.few_calls_from_objects(steps, &open.unknown_bare_calls));
    found_calls.extend(through_modules.open_calls);
    for (call_id, function) in &open.replaced_calls {
        let step = steps.iter().position(|step| step.ids.contains(function));
        found_calls.extend(step.map(|step| StepCall { step, call_id: *call_id }));
    }
    let mut all_calls = found_calls.clone();
    all_calls.extend(keys::find_calls_through_open_keys(db, &importables, steps, &in_objects)?);

    let holders = as_value.iter().map(|(found, _)| (found.step, &*found.place.file_path));
    let place_rows = places::find_rows(
        db,
        steps,
        &steps_in_objects,
        &uses_of_names,
        &holders.collect::<Vec<_>>(),
        &all_calls,
        &open.callers,
    )?;
    uses_of_names.add_calls(steps, &found_calls);
    let (possible_calls, placed_calls) =
        places::rank(place_rows, steps, &uses_of_names, &open.callers);

    let without_call = passed_on.into_iter().map(|(found, _)| found).chain(through_modules.uses);
    let (mut uses, of_others): (Vec<_>, Vec<_>) =
        without_call.partition(|found| steps[found.step].is_target);
    let of_others: Vec<_> = of_others
        .into_iter()
        .map(|UseWithoutCall { step, place, .. }| StepUse { step, place })
        .collect();
    let targets: Vec<_> = steps.iter().filter(|step| step.is_target).collect();
    let in_texts = std::mem::take(&mut open.in_texts);
    let passed_on_from_object = names::find_passed_on_from_object(db, &targets, in_texts)?;
    let mut list =
        not_checked::List::new(db, steps, targets.iter().map(|step| &*step.name).collect());
    list.same_name(uses_of_names.others(&placed_calls, &passed_on_from_object));
    list.passed_on(&of_others)?;
    let unnamed = unknown_holders::find_in_unnamed_objects(db, steps, &held)?;
    let mut objects_passed_on = through_modules.unclear;
    objects_passed_on.extend(unknown_holders::find_defaults_passed_on(db, &unnamed)?);
    list.module_passed_on(&objects_passed_on)?;
    list.in_unnamed_objects(&unnamed)?;
    list.asked_by_name(open.asked_by_name.take());
    list.outside_callers(outside_callers::find(db, open, languages)?);
    if languages != Languages::Others {
        // Only scripts have `import(path)`.
        let from_unknown_files =
            unknown_holders::find_taken_from_unknown_files(db, &importables, &open.module_objects)?;
        list.taken_from_unknown_files(&from_unknown_files)?;
    }
    list.creators(std::mem::take(&mut open.creators));
    list.own_versions(std::mem::take(&mut open.own_versions));
    list.unread_imports(&importables, false)?;

    let is_certain = possible_calls.places.is_empty() && uses.is_empty() && list.is_empty();
    // Who starts a file of Python takes no name of it.
    if is_certain && languages != Languages::Others {
        list.outside_callers(outside_callers::find_importers(db, open, &importables)?);
    }
    uses.retain(|found| !open.other_variables.contains(&found.symbol_id));
    Ok(Found {
        possible_calls: (!possible_calls.places.is_empty()).then_some(possible_calls),
        not_checked: list.finish(),
        uses: last_on_each_line(uses),
        may_be_imported_by_itself: importables::may_be_imported_by_itself(db, &importables)?,
    })
}

/// Imports that may use a constant or a type, and that lead nowhere, lead there
/// only under a condition, or stand in a file whose code isn't read.
pub(crate) fn find_unread_imports(
    db: &Connection,
    name: &str,
    ids: &[i64],
) -> rusqlite::Result<Option<NotChecked>> {
    let importables: Vec<_> =
        ids.iter().map(|id| Importable { step: 0, symbol_id: *id, is_target: true }).collect();
    let steps = [WalkStep {
        ids: ids.to_vec(),
        is_target: true,
        name: name.to_owned(),
        holder: None,
        file_path: String::new(),
        is_in_namespace: false,
        may_replace_others: false,
    }];
    let mut list = not_checked::List::new(db, &steps, FxHashSet::from_iter([name]));
    list.unread_imports(&importables, true)?;
    Ok(list.finish())
}

fn last_on_each_line(uses: Vec<UseWithoutCall>) -> Vec<UseWithoutCall> {
    let by_place: IndexMap<Place, UseWithoutCall> =
        uses.into_iter().map(|found| (found.place.clone(), found)).collect();
    by_place.into_values().collect()
}

fn step_ids(steps: &[WalkStep]) -> impl Iterator<Item = StepIds<'_>> {
    steps.iter().enumerate().map(|(step, WalkStep { ids, .. })| StepIds { step, ids })
}

static PASSED_ON: LazyLock<String> = LazyLock::new(|| {
    format!(
        include_str!("passed_on.sql"),
        not_import_or_export = NOT_IMPORT_OR_EXPORT,
        not_closing_tag = NOT_CLOSING_TAG,
    )
});

#[derive(Serialize)]
struct PassedOnIds<'a> {
    ids: &'a [i64],
    unnamed_ids: &'a [i64],
}

/// Uses of a step as a value, and whether each is `<Name />`.
fn find_passed_on(
    db: &Connection,
    steps: &[WalkStep],
) -> rusqlite::Result<Vec<(UseWithoutCall, bool)>> {
    let ids = steps.iter().map(|WalkStep { ids, holder, .. }| match holder.as_deref() {
        Some("") => PassedOnIds { ids: &[], unnamed_ids: ids },
        // Of members, only methods that are a value there are bound: `h.list` in Go, and
        // `items = _items` in a class of Python.
        _ => PassedOnIds { ids, unnamed_ids: &[] },
    });
    rows(db, &PASSED_ON, [json(&ids.collect::<Vec<_>>())], |row| {
        let found = UseWithoutCall {
            step: row.get(0)?,
            place: Place::read(row, 1)?,
            column_start: row.get(4)?,
            name: row.get(5)?,
            symbol_id: row.get(6)?,
        };
        Ok((found, row.get(3)?))
    })
}

const OBJECTS_AROUND: &str = include_str!("objects_around.sql");

/// The objects with a name that hold functions of the steps.
#[derive(Default)]
struct ObjectsAround {
    /// The steps in each object.
    objects: IndexMap<i64, Vec<usize>>,
    /// The functions in them.
    held: FxHashSet<i64>,
}

/// `const api = { save() {} }`: the object that holds a step.
fn find_objects_around(
    db: &Connection,
    steps: &[WalkStep],
    is_asked: impl Fn(&WalkStep) -> bool,
) -> rusqlite::Result<ObjectsAround> {
    let in_objects: Vec<_> = step_ids(steps)
        .filter(|one| {
            let step = &steps[one.step];
            (step.holder.as_deref() == Some("") || step.is_in_namespace) && is_asked(step)
        })
        .collect();
    let mut found = ObjectsAround::default();
    if in_objects.is_empty() {
        return Ok(found);
    }
    let objects: Vec<(usize, i64, i64)> = rows(db, OBJECTS_AROUND, [json(&in_objects)], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })?;
    for (step, object, function) in objects {
        found.objects.entry(object).or_default().push(step);
        found.held.insert(function);
    }
    Ok(found)
}

/// Calls by their names, how often a name is used.
type Counts = FxHashMap<String, usize>;
