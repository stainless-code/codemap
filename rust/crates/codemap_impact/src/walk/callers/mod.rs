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
use crate::versions::versions;
use bases::{Base, BaseCalls, BaseMembers};
use search::{CallerSearch, CallerStep};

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
    let mut walker = Walker::new(db, walk)?;
    let certain = walker.walk_certain()?;
    let via_base = walker.walk_via_bases(&certain)?;
    let has_skipped_bases = walk.skip_via_base && !via_base.is_empty();
    let row = |via_base, by_name| move |reached| Row { reached, via_base, by_name };
    let mut linked: Vec<_> = certain.into_iter().map(row(false, false)).collect();
    if !walk.skip_via_base {
        linked.extend(via_base.into_iter().map(row(true, false)));
    }
    let linked = last_of_each_node(linked, Row::caller);
    let listed: Vec<_> = linked.iter().map(|row| row.reached.clone()).collect();
    let by_name = walker.walk_by_name(&listed)?.into_iter().map(row(false, true));
    let rows = last_of_each_node(linked.into_iter().chain(by_name), Row::caller);
    walker.finish(&rows, has_skipped_bases)
}

struct Walker<'a, 'db> {
    db: &'db Connection,
    walk: &'a Walk<'a>,
    limits: Limits,
    search: CallerSearch<'db>,
    bases: BaseCalls<'db>,
    target_step: CallerStep,
    target_bases: BaseMembers,
    /// What the first walk found for the second one, by the step.
    bases_at: Vec<BaseMembers>,
    same_name: Aside,
    same_name_behind_base: Aside,
}

impl<'a, 'db> Walker<'a, 'db> {
    fn new(db: &'db Connection, walk: &'a Walk<'a>) -> rusqlite::Result<Self> {
        let search = CallerSearch::new(db, walk)?;
        let mut bases = BaseCalls::new(db);
        let target_step = search.target_step();
        let mut target_bases = BaseMembers::new();
        bases.add(&mut target_bases, &target_step.members)?;
        Ok(Self {
            db,
            walk,
            limits: Limits { depth: walk.depth_limit, rows: walk.row_cap },
            search,
            bases,
            target_step,
            target_bases,
            bases_at: Vec::new(),
            same_name: Aside::default(),
            same_name_behind_base: Aside::default(),
        })
    }

    fn walk_certain(&mut self) -> rusqlite::Result<Vec<Reached<Caller>>> {
        let limits = self.limits;
        breadth_first(&limits, [], &[], |frontier: &[Rc<Caller>], depth| {
            let (step, bases) = if depth == 0 {
                (self.target_step.clone(), self.target_bases.clone())
            } else {
                let step = self.search.step_from(frontier)?;
                let mut bases = BaseMembers::new();
                self.bases.add(&mut bases, &step.members)?;
                (step, bases)
            };
            let mut callers = self.search.callers_of(&step, &bases, &[])?;
            callers.retain(|caller| caller.link != Link::CalledViaBase);
            self.bases_at.push(bases);
            Ok(self.same_name.take_from(callers))
        })
    }

    fn walk_via_bases(
        &mut self,
        certain: &[Reached<Caller>],
    ) -> rusqlite::Result<Vec<Reached<Caller>>> {
        let limits = self.limits;
        breadth_first(&limits, [], certain, |frontier, depth| {
            let bases = self.bases_at.get_mut(depth as usize).map_or_default(std::mem::take);
            let callers = self.callers_with_bases(frontier, depth, bases)?;
            Ok(self.same_name_behind_base.take_from(callers))
        })
    }

    fn walk_by_name(
        &mut self,
        listed: &[Reached<Caller>],
    ) -> rusqlite::Result<Vec<Reached<Caller>>> {
        let limits = self.limits;
        breadth_first(&limits, [], listed, |frontier, depth| {
            let mut callers = self.callers_with_bases(frontier, depth, BaseMembers::new())?;
            let mut found: Vec<_> = self.same_name.at(depth).collect();
            if self.walk.skip_via_base {
                callers.retain(|caller| caller.link != Link::CalledViaBase);
            } else {
                found.extend(self.same_name_behind_base.at(depth));
            }
            found.extend(callers);
            Ok(found)
        })
    }

    /// Also those that call an interface or a base class of the last step.
    fn callers_with_bases(
        &mut self,
        frontier: &[Rc<Caller>],
        depth: u32,
        mut bases: BaseMembers,
    ) -> rusqlite::Result<Vec<Caller>> {
        let step = self.search.step_from(frontier)?;
        self.bases.add(&mut bases, &step.members)?;
        let calls = self.bases.calls_through(&bases)?;
        let mut followed = FxHashSet::default();
        for call in &calls {
            if !self.bases.is_widespread(call)? {
                followed.insert(caller_node(call));
            }
        }
        let is_last_step = depth + 1 == self.limits.depth;
        let mut callers = self.search.callers_of(&step, &bases, &calls)?;
        for caller in &mut callers {
            caller.not_followed = caller.link == Link::CalledViaBase
                && !followed.contains(&caller.node)
                && !is_last_step
                && caller.symbol_id.is_some();
        }
        Ok(callers)
    }

    fn finish(
        mut self,
        rows: &[Row],
        has_skipped_bases: bool,
    ) -> rusqlite::Result<CallerWalk<'db>> {
        let db = self.db;
        let ids: Vec<_> = rows.iter().filter_map(|row| row.caller().symbol_id).collect();
        let by_id: FxHashMap<i64, Rc<Definition>> =
            find_definitions_by_id(db, &ids)?.into_iter().map(|one| (one.id, one)).collect();
        let definition_of = |row: &Row| row.caller().symbol_id.and_then(|id| by_id.get(&id));
        let mut nodes = Vec::new();
        let mut is_recursive = !self.search.target_calls.is_empty();
        for row in rows {
            let of_target = self.add_nodes(&mut nodes, row, definition_of(row))?;
            is_recursive |= of_target && row.reached.depth == 1;
        }

        let (created_by, callers): (Vec<_>, Vec<_>) =
            rows.iter().partition(|row| row.caller().link == Link::CreatedBy);
        let creators: Vec<_> = created_by.into_iter().filter_map(definition_of).collect();
        let listed = ListedCallers {
            nodes: callers.iter().map(|row| row.caller().node.clone()).collect(),
            calls: callers.iter().flat_map(|row| row.caller().calls.keys().copied()).collect(),
            target_ids: self.search.target_ids.iter().copied().collect(),
        };
        let is_certain = |row: &&Row| row.reached.depth == 1 && !row.via_base && !row.by_name;
        let has_certain_caller = callers.iter().copied().any(|row| is_certain(&row));
        let depth_limit = self.limits.depth;
        let walked = callers
            .iter()
            .filter(|row| row.reached.depth < depth_limit && !row.caller().not_followed)
            .filter_map(|row| definition_of(row));
        let targets = &self.search.targets;
        let (asked, properties) = if self.walk.property.is_some() {
            (&[][..], &targets[..])
        } else {
            (&targets[..], &[][..])
        };
        let mut steps = steps_of(asked.iter().chain(walked), &self.bases, &self.search.target_ids);
        for step in &mut steps {
            let own = step.ids.iter().map(|id| (*id, &*step.file_path));
            step.ids.extend(versions(db, own)?);
        }
        let property = steps_of(properties.iter(), &self.bases, &self.search.target_ids);
        let file_of_target =
            targets.iter().map(|target| (target.id, target.file_path.clone())).collect();
        let own_versions = self.bases.find_own_versions(targets, &listed)?;
        Ok(CallerWalk {
            nodes,
            file_of_target,
            is_recursive,
            base_members: self.target_bases.values().map(Base::describe).collect(),
            has_skipped_bases,
            ids_from_object: self.search.ids_from_object,
            open: OpenCalls {
                steps,
                named_base_members: self.bases.named_members,
                other_variables: self.search.other_variables,
                unknown_bare_calls: self.search.unknown_bare_calls,
                replaced_calls: self.search.replaced_calls,
                calls_of_object_functions: self.search.calls_of_object_functions,
                module_objects: self.search.module_objects,
                callers: listed,
                has_certain_caller,
                property,
                creators: used_creators(db, &creators)?,
                own_versions,
                in_texts: Vec::new(),
                asked_by_name: None,
            },
        })
    }

    /// Adds the caller, or its fields that call. Gives whether the target itself
    /// is one of them, which isn't listed.
    fn add_nodes(
        &self,
        nodes: &mut Vec<WalkedNode>,
        row: &Row,
        definition: Option<&Rc<Definition>>,
    ) -> rusqlite::Result<bool> {
        let calls: Vec<_> = row.caller().calls.values().cloned().collect();
        let Some(definition) = definition else {
            nodes.push(node_of(row, calls));
            return Ok(false);
        };
        let parts = if definition.kind == "class" && row.caller().link != Link::CreatedBy {
            fields::split_by_field(self.db, definition, calls)?
        } else {
            vec![(fields::Part::of(definition), calls)]
        };
        let mut has_target = false;
        for (part, calls) in parts {
            if self.search.target_ids.contains(&part.id) {
                has_target = true;
                continue;
            }
            nodes.push(WalkedNode {
                name: Some(part.name),
                line_start: Some(part.line_start),
                symbol_id: Some(part.id),
                ..node_of(row, calls)
            });
        }
        Ok(has_target)
    }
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
