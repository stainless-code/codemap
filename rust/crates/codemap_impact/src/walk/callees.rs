//! What the target calls, what those call, and so on.

use std::rc::Rc;

use codemap_text::locale_compare;
use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};

use super::breadth::{Limits, Step, breadth_first};
use super::definitions::{
    By, CallSite, Definition, DefinitionNode, Values, find_call_sites, find_definitions,
    find_definitions_by_id, is_callable, is_member_kind,
};
use super::{Direction, Edge, Kind, Walk, WalkedNode};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum CalleeNode {
    /// Several functions have the name, or none.
    Name(String),
    Library(String),
    /// A variable whose value nobody knows, in its file.
    Value(String, Option<i64>),
    Definition(DefinitionNode),
}

struct Callee {
    node: CalleeNode,
    name: String,
    /// The file with the call.
    file_path: String,
    definition: Option<Rc<Definition>>,
    is_created: bool,
}

impl Step for Callee {
    type Node = CalleeNode;

    fn node(&self) -> CalleeNode {
        self.node.clone()
    }

    fn name_in_file(&self) -> (String, String) {
        (self.name.clone(), self.file_path.clone())
    }

    fn is_end(&self) -> bool {
        self.is_created
    }
}

pub(super) fn walk_callees(walk: &Walk) -> rusqlite::Result<Vec<WalkedNode>> {
    let targets = walk.definitions();
    let mut visited = vec![CalleeNode::Name(walk.target.name.clone())];
    visited.extend(targets.iter().map(|target| CalleeNode::Definition(target.node())));
    let limits = Limits { depth: walk.depth_limit, rows: walk.row_cap };
    let mut values = Values::new(walk.db);
    let reached = breadth_first(&limits, visited, &[], |frontier, depth| {
        let calls =
            if depth == 0 { calls_in_target(walk, &targets)? } else { calls_in(walk, frontier)? };
        callees_of(walk, calls, &mut values)
    })?;
    let node = |found: super::breadth::Reached<Callee>| {
        let Callee { name, file_path, definition, is_created, .. } = &*found.step;
        let edge = if *is_created { Edge::Creates } else { Edge::Calls };
        let here = definition.as_ref().filter(|one| one.file_path == *file_path);
        WalkedNode {
            name: Some(name.clone()),
            line_start: here.map(|one| one.line_start),
            symbol_id: definition.as_ref().map(|one| one.id),
            ..WalkedNode::new(found.depth, Direction::Down, edge, Kind::Symbol, file_path.clone())
        }
    };
    Ok(reached.into_iter().map(node).collect())
}

fn calls_in_target(walk: &Walk, targets: &[Rc<Definition>]) -> rusqlite::Result<Vec<CallSite>> {
    let target = walk.target;
    let files: FxHashSet<_> = target.matched_in.iter().collect();
    let mut calls = find_call_sites(walk.db, By::CallerName, &[&target.name])?;
    calls.retain(|call| {
        let is_of_target = |id| targets.iter().any(|one| one.id == id);
        (files.is_empty() || files.contains(&call.file_path))
            && (target.member_of.is_none() || call.caller_symbol_id.is_none_or(is_of_target))
    });
    Ok(calls)
}

fn calls_in(walk: &Walk, frontier: &[Rc<Callee>]) -> rusqlite::Result<Vec<CallSite>> {
    let mut names: IndexSet<&str> = IndexSet::new();
    let mut by_name: FxHashSet<&str> = FxHashSet::default();
    let mut wanted = FxHashSet::default();
    let mut wanted_in_file = FxHashSet::default();
    for callee in frontier {
        match (&callee.definition, &callee.node) {
            (Some(one), _) => {
                names.insert(&one.name);
                wanted.insert(one.node());
                wanted_in_file.insert((&*one.name, &*one.file_path));
            }
            (None, CalleeNode::Name(name)) => {
                names.insert(name);
                by_name.insert(name);
            }
            (None, _) => {}
        }
    }
    let definitions = find_definitions(walk.db, names.iter().copied())?;
    let by_id: FxHashMap<_, _> = definitions.iter().map(|one| (one.id, one)).collect();
    let names: Vec<_> = names.into_iter().collect();
    let mut calls = find_call_sites(walk.db, By::CallerName, &names)?;
    calls.retain(|call| {
        let is_by_name = by_name.contains(&*call.caller_name);
        match call.caller_symbol_id.and_then(|id| by_id.get(&id)) {
            Some(caller) => is_by_name && !caller.is_member || wanted.contains(&caller.node()),
            None => is_by_name || wanted_in_file.contains(&(&*call.caller_name, &*call.file_path)),
        }
    });
    Ok(calls)
}

/// The functions and classes with one name, by the file that defines them.
#[derive(Default)]
struct Callables<'a> {
    count: usize,
    by_file: IndexMap<&'a str, Vec<&'a Rc<Definition>>>,
}

impl<'a> Callables<'a> {
    fn among(definitions: &'a [Rc<Definition>]) -> FxHashMap<&'a str, Self> {
        let mut callables: FxHashMap<&str, Self> = FxHashMap::default();
        for one in definitions.iter().filter(|one| is_callable(&one.kind)) {
            let named = callables.entry(&one.name).or_default();
            named.count += 1;
            named.by_file.entry(&one.file_path).or_default().push(one);
        }
        callables
    }

    /// The one that `call` means, going by its name.
    fn meant_by(&self, call: &CallSite) -> Option<&'a Rc<Definition>> {
        if self.count == 1 {
            return self.by_file.first().map(|(_, found)| found[0]);
        }
        match self.by_file.get(&*call.file_path).map(Vec::as_slice) {
            Some([local]) if !call.is_unfollowed_import() => Some(local),
            _ => None,
        }
    }
}

fn callees_of(
    walk: &Walk,
    mut calls: Vec<CallSite>,
    values: &mut Values,
) -> rusqlite::Result<Vec<Callee>> {
    calls.sort_by(|a, b| {
        locale_compare(&a.callee_name, &b.callee_name)
            .then_with(|| locale_compare(&a.file_path, &b.file_path))
    });
    let definitions = find_definitions(walk.db, calls.iter().map(|call| &*call.callee_name))?;
    let mut by_id: FxHashMap<_, _> =
        definitions.iter().map(|one| (one.id, Rc::clone(one))).collect();
    // A resolved alias or `ns.fn` names a symbol that the written name does not.
    let unknown: Vec<_> = calls
        .iter()
        .filter(|call| call.leads_to_definition())
        .filter_map(|call| call.callee_symbol_id)
        .filter(|id| !by_id.contains_key(id))
        .collect();
    by_id.extend(find_definitions_by_id(walk.db, &unknown)?.into_iter().map(|one| (one.id, one)));

    let callables = Callables::among(&definitions);
    let mut callees = Vec::new();
    for call in calls {
        let resolved = call.callee_symbol_id.filter(|_| call.creates || call.leads_to_definition());
        let (node, definition) = if let Some(id) = resolved {
            (None, by_id.get(&id).cloned())
        // Under a node of its own, so that the walk ends here without hiding the
        // same name where another call can be followed.
        } else if call.is_of_library() {
            (Some(CalleeNode::Library(call.callee_name.clone())), None)
        } else if values.is_unknown(&call)? {
            (Some(CalleeNode::Value(call.file_path.clone(), call.callee_symbol_id)), None)
        } else {
            let named = callables.get(&*call.callee_name);
            (None, named.and_then(|named| named.meant_by(&call)).cloned())
        };
        let is_created = call.creates && node.is_none();
        let is_of_member = call.callee_kind.as_deref().is_some_and(is_member_kind);
        let name = match &definition {
            Some(one) if is_of_member => one.name.clone(),
            _ => call.callee_name.clone(),
        };
        let node = node.unwrap_or_else(|| match &definition {
            Some(one) => CalleeNode::Definition(one.node()),
            None => CalleeNode::Name(call.callee_name.clone()),
        });
        callees.push(Callee { node, name, file_path: call.file_path, definition, is_created });
    }
    Ok(callees)
}
