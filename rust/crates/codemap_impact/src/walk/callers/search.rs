use std::rc::Rc;

use codemap_text::{has_python_ending, locale_compare};
use indexmap::map::Entry;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::super::Walk;
use super::super::definitions::{
    By, CallSite, Definition, Remembered, Values, find_call_sites, find_definitions,
    find_definitions_by_id, find_ids_from_object, is_callable, is_definition,
};
use super::bases::BaseMembers;
use super::{Caller, Link, caller_node};
use crate::go_types;
use crate::languages::Languages;
use crate::module_objects::ModuleObjectSearch;
use crate::object_functions::find_certain_calls;
use crate::possible_calls::BareCall;
use crate::sql::{json, rows};

const REPLACED: &str = include_str!("replaced.sql");
const MADE_CLASSES: &str = include_str!("made_classes.sql");

const OWN_CLASSES: &str = "
  SELECT own.id FROM json_each(?) maker
  CROSS JOIN symbols m ON m.id = maker.value AND m.kind = 'method' AND m.name = 'constructor'
  CROSS JOIN symbols own ON own.name = m.parent_name AND own.file_path = m.file_path
    AND own.class_scope_id = m.class_scope_id AND own.kind = 'class'";

/// A name that only counts in one file.
type NameInFile = (String, String);

/// What a step looks for: the functions, and how a call may name them.
#[derive(Clone, Default)]
pub(super) struct CallerStep {
    ids: IndexSet<i64>,
    pub(super) members: Vec<Rc<Definition>>,
    /// Calls with these names are worth a look.
    names: IndexSet<String>,
    /// Only one function has this name, so a call means it from everywhere.
    anywhere: FxHashSet<String>,
    in_file: FxHashSet<NameInFile>,
    /// An import of this name that nobody could follow may mean it.
    importable: FxHashSet<String>,
    /// Nothing defines the target.
    is_only_a_name: bool,
    is_target: bool,
}

/// `new Store()` calls the `constructor` of `Store`, and in Python `Store()` calls
/// `__new__` and `__init__`.
fn makes_objects(one: &Definition) -> bool {
    one.kind == "method"
        && match &*one.name {
            "__init__" | "__new__" => true,
            "constructor" => !has_python_ending(&one.file_path),
            _ => false,
        }
}

impl CallerStep {
    /// Calls lead to one of the versions that a package of Go has for each system.
    fn add_versions(&mut self, db: &Connection) -> rusqlite::Result<()> {
        let own = self.members.iter().map(|one| (one.id, &*one.file_path));
        self.ids.extend(go_types::versions(db, own)?);
        Ok(())
    }

    /// Whoever makes an object of a class calls these methods of it.
    fn add_made_classes(&mut self, db: &Connection) -> rusqlite::Result<()> {
        let makers = self.members.iter().filter(|one| makes_objects(one));
        let makers: Vec<_> = makers.map(|one| one.id).collect();
        if !makers.is_empty() {
            self.ids.extend(rows::<i64>(db, MADE_CLASSES, [json(&makers)], |row| row.get(0))?);
        }
        Ok(())
    }
}

pub(super) struct CallerSearch<'db> {
    db: &'db Connection,
    pub(super) targets: Vec<Rc<Definition>>,
    pub(super) target_ids: IndexSet<i64>,
    /// Targets like `const { save } = store`, beside real definitions.
    pub(super) ids_from_object: FxHashSet<i64>,
    pub(super) other_variables: FxHashSet<i64>,
    pub(super) unknown_bare_calls: IndexMap<i64, BareCall>,
    pub(super) calls_of_object_functions: IndexSet<i64>,
    pub(super) module_objects: ModuleObjectSearch<'db>,
    /// Calls through an object whose function may be another one by then, with
    /// the function that was in it.
    pub(super) replaced_calls: IndexMap<i64, i64>,
    /// Calls of the target in the target.
    pub(super) target_calls: FxHashSet<i64>,
    target_step: CallerStep,
    is_defined: bool,
    /// Where the target can be used.
    languages: Languages,
    values: Values<'db>,
    calls_named: Remembered<String, CallSite>,
    calls_in_objects: Remembered<i64, CallSite>,
    definitions_named: Remembered<String, Definition>,
}

impl<'db> CallerSearch<'db> {
    pub(super) fn new(db: &'db Connection, walk: &Walk) -> rusqlite::Result<Self> {
        let name = &walk.target.name;
        let in_files = walk.definitions();
        // `const save = require("save")` is no definition of its own.
        let required: FxHashSet<_> = find_call_sites(db, By::CalleeName, &[name])?
            .iter()
            .filter(|call| call.is_of_library())
            .filter_map(|call| call.callee_symbol_id)
            .collect();
        let is_own = |one: &&Rc<Definition>| one.kind != "param" && !required.contains(&one.id);
        let own: Vec<_> = in_files.iter().filter(is_own).cloned().collect();
        let mut targets = if own.is_empty() { in_files } else { own };
        // Who has the class can call its constructor.
        let mut classes = Vec::new();
        if name == "constructor" {
            let makers = targets.iter().filter(|one| makes_objects(one));
            let makers: Vec<_> = makers.map(|one| one.id).collect();
            let ids: Vec<i64> = rows(db, OWN_CLASSES, [json(&makers)], |row| row.get(0))?;
            classes = find_definitions_by_id(db, &ids)?;
            targets.extend_from_slice(&classes);
        }
        let target_ids: IndexSet<_> = targets.iter().map(|one| one.id).collect();
        let ids: Vec<_> = target_ids.iter().copied().collect();
        let from_object =
            if targets.len() > 1 { find_ids_from_object(db, &ids)? } else { Vec::new() };
        let ids_from_object: FxHashSet<_> = if from_object.len() == targets.len() {
            FxHashSet::default()
        } else {
            from_object.into_iter().collect()
        };
        let is_other_variable = |one: &&Rc<Definition>| {
            !is_definition(&one.kind) && one.scope != 0 && !ids_from_object.contains(&one.id)
        };
        let other_variables = if targets.iter().any(|one| is_definition(&one.kind)) {
            targets.iter().filter(is_other_variable).map(|one| one.id).collect()
        } else {
            FxHashSet::default()
        };

        let mut target_step = CallerStep {
            ids: target_ids.clone(),
            members: targets.clone(),
            importable: FxHashSet::from_iter([name.clone()]),
            is_only_a_name: targets.is_empty(),
            is_target: true,
            ..CallerStep::default()
        };
        if walk.property.is_none() {
            target_step.names.insert(name.clone());
        }
        if walk.is_scoped && is_shared(&walk.namesakes) {
            let files = walk.target.matched_in.iter();
            target_step.in_file = files.map(|file| (name.clone(), file.clone())).collect();
        } else {
            target_step.anywhere.insert(name.clone());
        }
        for Definition { name, file_path, .. } in classes.iter().map(|class| &**class) {
            target_step.names.insert(name.clone());
            target_step.importable.insert(name.clone());
            target_step.in_file.insert((name.clone(), file_path.clone()));
        }
        target_step.add_made_classes(db)?;
        target_step.add_versions(db)?;
        let languages = Languages::of(db, targets.iter().map(|one| &*one.file_path))?;
        Ok(Self {
            db,
            languages,
            is_defined: walk.namesakes.iter().any(|one| is_own(&one)),
            targets,
            target_ids,
            ids_from_object,
            other_variables,
            unknown_bare_calls: IndexMap::new(),
            calls_of_object_functions: IndexSet::new(),
            module_objects: ModuleObjectSearch::new(db),
            replaced_calls: IndexMap::new(),
            target_calls: FxHashSet::default(),
            target_step,
            values: Values::new(db),
            calls_named: Remembered::default(),
            calls_in_objects: Remembered::default(),
            definitions_named: Remembered::default(),
        })
    }

    pub(super) fn target_step(&self) -> CallerStep {
        self.target_step.clone()
    }

    /// Goes on from callers to their callers.
    pub(super) fn step_from(&mut self, frontier: &[Rc<Caller>]) -> rusqlite::Result<CallerStep> {
        let db = self.db;
        self.definitions_named.read(
            frontier.iter().map(|caller| caller.name.clone()),
            |names| find_definitions(db, names.iter().map(String::as_str)),
            |one| one.name.clone(),
        )?;
        let mut by_id = FxHashMap::default();
        for caller in frontier {
            let namesakes = self.definitions_named.get(&caller.name);
            by_id.extend(namesakes.iter().map(|one| (one.id, one)));
        }
        let mut step = CallerStep::default();
        let mut shared: FxHashMap<&str, bool> = FxHashMap::default();
        for caller in frontier {
            let name = &caller.name;
            let namesakes = self.definitions_named.get(name);
            step.names.insert(name.clone());
            let own = caller.symbol_id.and_then(|id| by_id.get(&id));
            if let Some(own) = own {
                let node = own.node();
                for overload in namesakes.iter().filter(|one| one.node() == node) {
                    step.ids.insert(overload.id);
                    step.members.push(Rc::clone(overload));
                }
            }
            let is_member = own.is_some_and(|own| own.is_member);
            if !is_member {
                step.importable.insert(name.clone());
            }
            if is_member || *shared.entry(name).or_insert_with(|| is_shared(namesakes)) {
                step.in_file.insert((name.clone(), caller.node.file_path.clone()));
            } else {
                step.anywhere.insert(name.clone());
            }
        }
        step.add_made_classes(db)?;
        step.add_versions(db)?;
        Ok(step)
    }

    pub(super) fn callers_of(
        &mut self,
        step: &CallerStep,
        bases: &BaseMembers,
        calls_of_bases: &[Rc<CallSite>],
    ) -> rusqlite::Result<Vec<Caller>> {
        let mut callers: IndexMap<_, Caller> = IndexMap::new();
        let mut calls = self.calls_worth_a_look(step, calls_of_bases)?;
        self.languages.keep_calls(self.db, &mut calls, |call| call.id)?;
        self.find_replaced(step, &calls)?;
        for call in calls {
            if self.replaced_calls.contains_key(&call.id) {
                continue;
            }
            let id = call.callee_symbol_id;
            let is_resolved =
                call.object_function_id.is_some() || id.is_some_and(|id| step.ids.contains(&id));
            let is_via_base = !is_resolved && id.is_some_and(|id| bases.contains_key(&id));
            if !is_resolved && !is_via_base && !self.is_meant_by_name(step, &call)? {
                if call.is_of_unknown_value() {
                    let is_from_object = call.callee_kind.as_deref() != Some("param")
                        && self.values.is_from_object(&call)?;
                    let name = call.callee_name.clone();
                    self.unknown_bare_calls.insert(call.id, BareCall { name, is_from_object });
                }
                continue;
            }
            if call.caller_symbol_id.is_some_and(|id| self.target_ids.contains(&id)) {
                if step.is_target {
                    self.target_calls.insert(call.id);
                }
                continue;
            }
            let is_same_name = id.is_some_and(|id| self.ids_from_object.contains(&id));
            let link = if call.creates {
                Link::CreatedBy
            } else if is_via_base {
                Link::CalledViaBase
            } else if step.is_only_a_name || is_resolved && !is_same_name {
                Link::CalledBy
            } else {
                Link::SameName
            };
            let node = caller_node(&call);
            let caller = || Caller {
                node: node.clone(),
                name: call.caller_name.clone(),
                symbol_id: call.caller_symbol_id,
                link,
                calls: IndexMap::from([(call.id, Rc::clone(&call))]),
                not_followed: false,
            };
            match callers.entry(node.clone()) {
                Entry::Vacant(entry) => {
                    entry.insert(caller());
                }
                Entry::Occupied(mut known) if link < known.get().link => {
                    known.insert(caller());
                }
                Entry::Occupied(mut known) if link == known.get().link => {
                    known.get_mut().calls.insert(call.id, call);
                }
                Entry::Occupied(_) => {}
            }
        }
        let mut callers: Vec<_> = callers.into_values().collect();
        callers.sort_by(|a, b| {
            let is_via_base = |caller: &Caller| caller.link == Link::CalledViaBase;
            is_via_base(a)
                .cmp(&is_via_base(b))
                .then_with(|| locale_compare(&a.name, &b.name))
                .then_with(|| locale_compare(&a.node.file_path, &b.node.file_path))
                .then(a.symbol_id.unwrap_or(0).cmp(&b.symbol_id.unwrap_or(0)))
        });
        Ok(callers)
    }

    /// `const store = { save }; store.save = other;` and then `store.save()`.
    fn find_replaced(&mut self, step: &CallerStep, calls: &[Rc<CallSite>]) -> rusqlite::Result<()> {
        let mut function_of: IndexMap<i64, i64> = IndexMap::new();
        for call in calls {
            if let Some(id) = call.callee_symbol_id.filter(|id| step.ids.contains(id))
                && call.callee_kind.as_deref() == Some("function")
                && call.callee_name.contains('.')
            {
                function_of.insert(call.id, id);
            }
        }
        if function_of.is_empty() {
            return Ok(());
        }
        let calls: Vec<_> = function_of.keys().collect();
        let replaced: Vec<i64> = rows(self.db, REPLACED, [json(&calls)], |row| row.get(0))?;
        self.replaced_calls.extend(replaced.into_iter().map(|call| (call, function_of[&call])));
        Ok(())
    }

    /// All calls with the name of the step, and those that lead to it by
    /// another name.
    fn calls_worth_a_look(
        &mut self,
        step: &CallerStep,
        calls_of_bases: &[Rc<CallSite>],
    ) -> rusqlite::Result<Vec<Rc<CallSite>>> {
        let db = self.db;
        self.calls_named.read(
            step.names.iter().cloned(),
            |names| Ok(in_rc(find_call_sites(db, By::CalleeName, names)?)),
            |call| call.callee_name.clone(),
        )?;
        let in_objects: Vec<_> =
            step.members.iter().filter(|one| one.is_in_object).map(|one| one.id).collect();
        let (module_objects, certain) = (&self.module_objects, &mut self.calls_of_object_functions);
        self.calls_in_objects.read(
            in_objects.iter().copied(),
            |ids| {
                let mut function_of: IndexMap<i64, i64> = IndexMap::new();
                for call in find_certain_calls(db, ids, module_objects)? {
                    function_of.insert(call.call_id, call.function_id);
                }
                certain.extend(function_of.keys());
                let calls: Vec<_> = function_of.keys().collect();
                let mut calls = find_call_sites(db, By::Id, &calls)?;
                for call in &mut calls {
                    call.object_function_id = function_of.get(&call.id).copied();
                }
                Ok(in_rc(calls))
            },
            |call| call.object_function_id.unwrap_or_default(),
        )?;
        let ids: Vec<_> = step.ids.iter().collect();
        let mut calls = Vec::new();
        for name in &step.names {
            calls.extend_from_slice(self.calls_named.get(name));
        }
        calls.extend(find_call_sites(db, By::CalleeId, &ids)?.into_iter().map(Rc::new));
        calls.extend_from_slice(calls_of_bases);
        let mut seen = FxHashSet::default();
        for id in in_objects {
            if seen.insert(id) {
                calls.extend_from_slice(self.calls_in_objects.get(&id));
            }
        }
        Ok(calls)
    }

    /// Whether a call that leads elsewhere, or nowhere, may still mean the step.
    fn is_meant_by_name(&mut self, step: &CallerStep, call: &CallSite) -> rusqlite::Result<bool> {
        let is_of_library = self.is_defined && (call.is_of_library() || call.is_built_into_go());
        let leads_elsewhere = call.callee_kind.as_deref().is_some_and(is_callable);
        if call.creates || is_of_library || leads_elsewhere {
            return Ok(false);
        }
        let name = &call.callee_name;
        let has_name = step.anywhere.contains(name)
            || step.in_file.contains(&(name.clone(), call.file_path.clone()))
            || call.is_unfollowed_import() && step.importable.contains(name);
        Ok(has_name && !self.values.is_unknown(call)?)
    }
}

fn in_rc(calls: Vec<CallSite>) -> Vec<Rc<CallSite>> {
    calls.into_iter().map(Rc::new).collect()
}

/// Whether several functions have the name. A bare name rarely means a member,
/// so members count only among themselves.
fn is_shared(namesakes: &[Rc<Definition>]) -> bool {
    let has_others = namesakes.iter().any(|one| !one.is_member);
    let places: FxHashSet<_> = namesakes
        .iter()
        .filter(|one| !(has_others && one.is_member))
        .filter(|one| is_callable(&one.kind) || one.kind == "method")
        .map(|one| (&one.file_path, &one.parent_name))
        .collect();
    places.len() > 1
}
