use std::hash::Hash;
use std::rc::Rc;

use indexmap::IndexMap;
use rustc_hash::{FxHashMap, FxHashSet};

/// Something that a walk reaches.
pub(super) trait Step {
    type Node: Clone + Eq + Hash;

    /// What it goes on from. Each is visited once.
    fn node(&self) -> Self::Node;
    /// What counts as one row for the limit.
    fn name_in_file(&self) -> (String, String);
    /// It is listed, but the walk doesn't go on from it.
    fn is_end(&self) -> bool;
}

#[derive(Debug)]
pub(super) struct Reached<T> {
    pub(super) step: Rc<T>,
    pub(super) depth: u32,
}

impl<T> Clone for Reached<T> {
    fn clone(&self) -> Self {
        Self { step: Rc::clone(&self.step), depth: self.depth }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Limits {
    pub(super) depth: u32,
    pub(super) rows: usize,
}

/// Goes on with `neighbours` until nothing new comes or a limit is reached.
/// They get what the last step found, which is nothing the first time.
///
/// A step in `already_listed` isn't listed again. The walk goes on from it only
/// if it is nearer here than there.
pub(super) fn breadth_first<T: Step>(
    limits: &Limits,
    visited: impl IntoIterator<Item = T::Node>,
    already_listed: &[Reached<T>],
    mut neighbours: impl FnMut(&[Rc<T>], u32) -> rusqlite::Result<Vec<T>>,
) -> rusqlite::Result<Vec<Reached<T>>> {
    let mut visited: FxHashSet<T::Node> = visited.into_iter().collect();
    let mut names: FxHashSet<_> =
        already_listed.iter().map(|known| known.step.name_in_file()).collect();
    let listed: FxHashMap<_, _> =
        already_listed.iter().map(|known| (known.step.node(), known)).collect();
    let last_listed = already_listed.iter().map(|known| known.depth).max().unwrap_or(0);
    let mut reached: IndexMap<T::Node, Reached<T>> = IndexMap::new();
    let mut frontier: Vec<Rc<T>> = Vec::new();
    for depth in 0..limits.depth {
        let goes_on = depth == 0
            || (!frontier.is_empty() || depth <= last_listed) && names.len() < limits.rows;
        if !goes_on {
            break;
        }
        let mut next = Vec::new();
        for step in neighbours(&frontier, depth)? {
            let node = step.node();
            if visited.contains(&node) {
                continue;
            }
            let known = listed.get(&node);
            let step = Rc::new(step);
            if step.is_end() {
                if known.is_some() || reached.contains_key(&node) {
                    continue;
                }
            } else {
                let known = known.filter(|known| !known.step.is_end());
                if known.is_some_and(|known| known.depth <= depth + 1) {
                    continue;
                }
                visited.insert(node.clone());
                next.push(Rc::clone(&step));
                if known.is_some() {
                    continue;
                }
            }
            names.insert(step.name_in_file());
            reached.insert(node, Reached { step, depth: depth + 1 });
            if depth > 0 && names.len() >= limits.rows {
                return Ok(reached.into_values().collect());
            }
        }
        frontier = next;
    }
    Ok(reached.into_values().collect())
}

/// Each node once, where it came first, with what came last.
pub(super) fn last_of_each_node<T: Step, R>(
    rows: impl IntoIterator<Item = R>,
    step: impl Fn(&R) -> &T,
) -> Vec<R> {
    let mut last: IndexMap<T::Node, R> = IndexMap::new();
    for row in rows {
        last.insert(step(&row).node(), row);
    }
    last.into_values().collect()
}
