//! Who calls the target, who calls those, and so on.
//!
//! Three walks, from the most certain to the least: calls that lead to a
//! function, calls through an interface or a base class, and calls of which
//! only the name fits. A caller is listed where it is most certain.

mod bases;
mod fields;
mod search;

use std::rc::Rc;

use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::breadth::{Limits, Reached, Step, breadth_first, last_of_each_node};
use super::definitions::{CallSite, Definition, find_definitions_by_id, is_member_kind};
use super::{BaseMember, CallsOfCaller, Direction, Edge, Kind, Walk, WalkedNode};
use crate::place::Place;
use crate::possible_calls::{CallerNode, Callers as ListedCallers, Creator, OpenCalls, WalkStep};
use crate::sql::has_rows;
use bases::{BaseCalls, BaseMembers};
use search::CallerSearch;

/// How a caller is tied to what it calls, from the strongest to the weakest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Link {
    CalledBy,
    CalledViaBase,
    SameName,
    CreatedBy,
}

#[derive(Clone, Debug)]
struct Caller {
    node: CallerNode,
    name: String,
    symbol_id: Option<i64>,
    link: Link,
    calls: IndexMap<i64, Rc<CallSite>>,
    not_followed: bool,
}

impl Step for Caller {
    type Node = CallerNode;

    fn node(&self) -> CallerNode {
        self.node.clone()
    }

    fn name_in_file(&self) -> (String, String) {
        (self.name.clone(), self.node.file_path.clone())
    }

    fn is_end(&self) -> bool {
        self.link == Link::CreatedBy || self.not_followed
    }
}

/// The callers, and what the walk to them left open.
pub(crate) struct CallerWalk<'db> {
    pub(crate) nodes: Vec<WalkedNode>,
    /// The definitions that are asked for.
    pub(crate) file_of_target: IndexMap<i64, String>,
    pub(crate) is_recursive: bool,
    pub(crate) base_members: Vec<BaseMember>,
    pub(crate) has_skipped_bases: bool,
    pub(crate) ids_from_object: FxHashSet<i64>,
    pub(crate) open: OpenCalls<'db>,
}

/// A row, and which walk found it.
#[derive(Clone)]
struct Row {
    reached: Reached<Caller>,
    via_base: bool,
    by_name: bool,
}

impl Row {
    fn caller(&self) -> &Caller {
        &self.reached.step
    }
}

/// Callers of which only the name fits, by the step that found them. They wait
/// for the last walk.
#[derive(Default)]
struct Aside(Vec<Vec<Caller>>);

impl Aside {
    /// Gives back the others.
    fn take_from(&mut self, callers: Vec<Caller>) -> Vec<Caller> {
        let (same_name, linked) =
            callers.into_iter().partition(|caller| caller.link == Link::SameName);
        self.0.push(same_name);
        linked
    }

    fn at(&self, depth: u32) -> impl Iterator<Item = Caller> {
        self.0.get(depth as usize).into_iter().flatten().cloned()
    }
}

pub(super) fn walk_callers<'db>(
    db: &'db Connection,
    walk: &Walk,
) -> rusqlite::Result<CallerWalk<'db>> {
    let mut search = CallerSearch::new(db, walk)?;
    let mut bases = BaseCalls::new(db);
    let limits = Limits { depth: walk.depth_limit, rows: walk.row_cap };
    let target_step = search.target_step();
    let mut target_bases = BaseMembers::new();
    bases.add(&mut target_bases, &target_step.members)?;

    let mut bases_at: Vec<BaseMembers> = Vec::new();
    let mut same_name = Aside::default();
    let certain = breadth_first(&limits, [], &[], |frontier: &[Rc<Caller>], depth| {
        let (step, of_step) = if depth == 0 {
            (target_step.clone(), target_bases.clone())
        } else {
            let step = search.step_from(frontier)?;
            let mut of_step = BaseMembers::new();
            bases.add(&mut of_step, &step.members)?;
            (step, of_step)
        };
        let mut callers = search.callers_of(&step, &of_step, &[])?;
        callers.retain(|caller| caller.link != Link::CalledViaBase);
        bases_at.push(of_step);
        Ok(same_name.take_from(callers))
    })?;

    let mut callers_and_base_callers = |frontier: &[Rc<Caller>], depth, mut known: BaseMembers| {
        let step = search.step_from(frontier)?;
        bases.add(&mut known, &step.members)?;
        let calls = bases.calls_through(&known)?;
        let mut followed = FxHashSet::default();
        for call in &calls {
            if !bases.is_widespread(call)? {
                followed.insert(caller_node(call));
            }
        }
        let is_last_step = depth + 1 == limits.depth;
        let mut callers = search.callers_of(&step, &known, &calls)?;
        for caller in &mut callers {
            caller.not_followed = caller.link == Link::CalledViaBase
                && !followed.contains(&caller.node)
                && !is_last_step
                && caller.symbol_id.is_some();
        }
        rusqlite::Result::<_>::Ok(callers)
    };
    let mut same_name_behind_base = Aside::default();
    let via_base = breadth_first(&limits, [], &certain, |frontier, depth| {
        let known = bases_at.get_mut(depth as usize).map(std::mem::take).unwrap_or_default();
        let callers = callers_and_base_callers(frontier, depth, known)?;
        Ok(same_name_behind_base.take_from(callers))
    })?;
    let has_skipped_bases = walk.skip_via_base && !via_base.is_empty();
    let row = |via_base, by_name| move |reached| Row { reached, via_base, by_name };
    let mut linked: Vec<_> = certain.into_iter().map(row(false, false)).collect();
    if !walk.skip_via_base {
        linked.extend(via_base.into_iter().map(row(true, false)));
    }
    let linked = last_of_each_node(linked, Row::caller);
    let listed: Vec<_> = linked.iter().map(|row| row.reached.clone()).collect();
    let by_name = breadth_first(&limits, [], &listed, |frontier, depth| {
        let mut callers = callers_and_base_callers(frontier, depth, BaseMembers::new())?;
        let mut found: Vec<_> = same_name.at(depth).collect();
        if walk.skip_via_base {
            callers.retain(|caller| caller.link != Link::CalledViaBase);
        } else {
            found.extend(same_name_behind_base.at(depth));
        }
        found.extend(callers);
        Ok(found)
    })?;
    let by_name = by_name.into_iter().map(row(false, true));
    let rows = last_of_each_node(linked.into_iter().chain(by_name), Row::caller);

    let ids: Vec<_> = rows.iter().filter_map(|row| row.caller().symbol_id).collect();
    let by_id: FxHashMap<i64, Rc<Definition>> =
        find_definitions_by_id(db, &ids)?.into_iter().map(|one| (one.id, one)).collect();
    let definition_of = |row: &Row| row.caller().symbol_id.and_then(|id| by_id.get(&id));
    let mut is_recursive = !search.target_calls.is_empty();
    let mut nodes = Vec::new();
    for row in &rows {
        let calls: Vec<_> = row.caller().calls.values().cloned().collect();
        let Some(definition) = definition_of(row) else {
            nodes.push(node_of(row, calls));
            continue;
        };
        let parts = if definition.kind == "class" && row.caller().link != Link::CreatedBy {
            fields::split_by_field(db, definition, calls)?
        } else {
            vec![(fields::Part::of(definition), calls)]
        };
        for (part, calls) in parts {
            if search.target_ids.contains(&part.id) {
                is_recursive |= row.reached.depth == 1;
                continue;
            }
            nodes.push(WalkedNode {
                name: Some(part.name),
                line_start: Some(part.line_start),
                symbol_id: Some(part.id),
                ..node_of(row, calls)
            });
        }
    }

    let (created_by, callers): (Vec<_>, Vec<_>) =
        rows.iter().partition(|row| row.caller().link == Link::CreatedBy);
    let listed = ListedCallers {
        nodes: callers.iter().map(|row| row.caller().node.clone()).collect(),
        target_ids: search.target_ids.iter().copied().collect(),
    };
    let is_walked =
        |row: &&&Row| row.reached.depth < walk.depth_limit && !row.caller().not_followed;
    let walked = callers.iter().filter(is_walked).filter_map(|row| definition_of(row));
    let targets = if walk.property.is_some() { &[] } else { &search.targets[..] };
    let steps = steps_of(targets.iter().chain(walked), &bases, &search.target_ids);
    let own_versions = bases.find_own_versions(&search.targets, &listed)?;
    let creators: Vec<_> = created_by.into_iter().filter_map(definition_of).collect();
    Ok(CallerWalk {
        nodes,
        file_of_target: search
            .targets
            .iter()
            .map(|target| (target.id, target.file_path.clone()))
            .collect(),
        is_recursive,
        base_members: target_bases.into_values().map(|base| base.describe()).collect(),
        has_skipped_bases,
        ids_from_object: search.ids_from_object,
        open: OpenCalls {
            steps,
            named_base_members: bases.named_members,
            other_variables: search.other_variables,
            unknown_bare_calls: search.unknown_bare_calls,
            calls_of_object_functions: search.calls_of_object_functions,
            module_objects: search.module_objects,
            callers: listed,
            creators: used_creators(db, &creators)?,
            own_versions,
        },
    })
}

fn caller_node(call: &CallSite) -> CallerNode {
    CallerNode::new(&call.file_path, call.caller_symbol_id, &call.caller_name)
}

fn node_of(row: &Row, calls: Vec<Rc<CallSite>>) -> WalkedNode {
    let caller = row.caller();
    let edge = match caller.link {
        Link::CalledBy => Edge::CalledBy,
        Link::CalledViaBase => Edge::CalledViaBase,
        Link::SameName => Edge::CalledByName,
        Link::CreatedBy => Edge::CreatedBy,
    };
    let file_path = caller.node.file_path.clone();
    WalkedNode {
        name: Some(caller.name.clone()),
        via_base: row.via_base,
        by_name: row.by_name,
        not_followed: caller.not_followed,
        calls: Some(describe_calls(calls)),
        ..WalkedNode::new(row.reached.depth, Direction::Up, edge, Kind::Symbol, file_path)
    }
}

fn describe_calls(mut calls: Vec<Rc<CallSite>>) -> CallsOfCaller {
    let callee_ids: IndexSet<_> =
        calls.iter().flat_map(|call| [call.callee_symbol_id, call.object_function_id]).collect();
    calls.sort_by_key(|call| (call.line_start, call.column_start));
    CallsOfCaller {
        lines: calls.iter().map(|call| call.line_start).collect(),
        first: Rc::clone(&calls[0]),
        callee_ids: callee_ids.into_iter().flatten().collect(),
    }
}

/// One step for each name in a class or a file, with all its overloads.
fn steps_of<'a>(
    definitions: impl Iterator<Item = &'a Rc<Definition>>,
    bases: &BaseCalls,
    target_ids: &IndexSet<i64>,
) -> Vec<WalkStep> {
    let mut steps: IndexMap<(Option<String>, String, String), WalkStep> = IndexMap::new();
    for one in definitions {
        let holder = is_member_kind(&one.kind).then(|| one.parent_name.clone().unwrap_or_default());
        let step = steps
            .entry((holder.clone(), one.name.clone(), one.file_path.clone()))
            .or_insert_with(|| WalkStep {
                ids: Vec::new(),
                is_target: false,
                name: one.name.clone(),
                holder,
                file_path: one.file_path.clone(),
                is_in_namespace: one.is_in_namespace,
                may_replace_others: false,
            });
        step.ids.push(one.id);
        step.may_replace_others |= bases.may_replace_others.contains(&one.id);
        step.is_target |= target_ids.contains(&one.id);
    }
    steps.into_values().collect()
}

const IS_USED: &str = "SELECT 1 FROM symbols s WHERE s.id = ? AND (
    EXISTS (SELECT 1 FROM bindings WHERE resolved_symbol_id = s.id)
    OR EXISTS (SELECT 1 FROM calls
               WHERE callee_symbol_id = s.id AND provenance = 'ast'))";

/// Functions that make the target, if anyone can get what they make.
fn used_creators(db: &Connection, creators: &[&Rc<Definition>]) -> rusqlite::Result<Vec<Creator>> {
    let mut used = Vec::new();
    for one in creators {
        if is_member_kind(&one.kind) || has_rows(db, IS_USED, [one.id])? {
            let place = Place { file_path: one.file_path.clone(), line_start: one.line_start };
            used.push(Creator { name: one.name.clone(), place });
        }
    }
    Ok(used)
}
