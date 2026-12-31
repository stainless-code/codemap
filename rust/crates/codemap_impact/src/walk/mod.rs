//! Step by step through calls or imports, away from one function or file.

mod breadth;
mod by_name;
mod callees;
mod callers;
mod definitions;
mod files;
mod target;

use std::rc::Rc;

use codemap_text::locale_compare;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::Problem;
use crate::answer::groups::{Group, group_of};
use crate::coverage::ResolutionCoverage;
use crate::subtypes::find_subtypes;
pub(crate) use by_name::{find_unfollowed, walk_by_name};
pub(crate) use callers::CallerWalk;
pub(crate) use definitions::CallSite;
use definitions::Definition;
pub use target::Target;
pub(crate) use target::{
    Among, defining_files, is_in_scope, is_property, looks_like_directory, not_defined,
    resolve_target, resolve_target_among,
};

const DEFAULT_DEPTH: u32 = 3;
const DEFAULT_LIMIT: usize = 500;
/// `depth: 0` means that nothing but the end of the graph stops the walk.
const UNBOUNDED: u32 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Up,
    Down,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Directions {
    Up,
    Down,
    #[default]
    Both,
}

/// What the walk follows.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Via {
    Dependencies,
    Calls,
    Imports,
    #[default]
    All,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "ImpactBackend")]
#[serde(rename_all = "snake_case")]
pub enum Backend {
    Dependencies,
    Calls,
    Imports,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, JsonSchema, Serialize)]
#[schemars(rename = "NodeKind")]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Symbol,
    File,
    Package,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Edge {
    CalledBy,
    CalledByName,
    CalledViaBase,
    Calls,
    CreatedBy,
    Creates,
    DependsOn,
    DependedOnBy,
    ExtendedBy,
    ImplementedBy,
    Imports,
    ImportedBy,
    UsedBy,
}

/// The calls that one caller holds.
#[derive(Clone, Debug)]
pub(crate) struct CallsOfCaller {
    /// From the first line to the last.
    pub(crate) lines: Vec<u32>,
    pub(crate) first: Rc<CallSite>,
    pub(crate) callee_ids: IndexSet<i64>,
}

/// A place that uses the target without a call.
#[derive(Clone, Debug)]
pub(crate) struct UseAt {
    pub(crate) column_start: u32,
    pub(crate) name: String,
    /// `shop: Shop`
    pub(crate) as_type: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct WalkedNode {
    pub(crate) depth: u32,
    pub(crate) direction: Direction,
    pub(crate) edge: Edge,
    pub(crate) kind: Kind,
    pub(crate) name: Option<String>,
    pub(crate) file_path: String,
    pub(crate) line_start: Option<u32>,
    /// Reached through an interface or a base class.
    pub(crate) via_base: bool,
    /// Only the name fits.
    pub(crate) by_name: bool,
    /// The walk ends here, although there is more.
    pub(crate) not_followed: bool,
    pub(crate) symbol_id: Option<i64>,
    pub(crate) calls: Option<CallsOfCaller>,
    pub(crate) used_at: Option<UseAt>,
}

impl WalkedNode {
    pub(crate) fn new(
        depth: u32,
        direction: Direction,
        edge: Edge,
        kind: Kind,
        file_path: String,
    ) -> Self {
        Self {
            depth,
            direction,
            edge,
            kind,
            name: None,
            file_path,
            line_start: None,
            via_base: false,
            by_name: false,
            not_followed: false,
            symbol_id: None,
            calls: None,
            used_at: None,
        }
    }

    pub(crate) fn is_type(&self) -> bool {
        self.used_at.as_ref().is_some_and(|at| at.as_type)
    }

    /// Certain rows first.
    pub(crate) fn uncertainty(&self) -> (bool, bool) {
        (self.by_name, self.via_base)
    }
}

/// A member of an interface or a base class that the target stands in for.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct BaseMember {
    pub member: String,
    pub file_path: String,
    pub line_start: u32,
}

/// Why the walk ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "ImpactEnd")]
#[serde(rename_all = "snake_case")]
pub enum Termination {
    Depth,
    Limit,
    CallersMayBeMissing,
    NotEverythingChecked,
    Exhausted,
}

#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
pub struct SkippedBackend {
    pub backend: Backend,
    pub reason: &'static str,
}

pub(crate) struct WalkedImpact {
    pub(crate) warning: Option<String>,
    pub(crate) target: Target,
    pub(crate) direction: Directions,
    pub(crate) via: &'static [Backend],
    /// As it was asked for: `0` is without a limit.
    pub(crate) depth_limit: u32,
    pub(crate) matches: Vec<WalkedNode>,
    pub(crate) max_depth_reached: u32,
    pub(crate) terminated_by: Termination,
    pub(crate) skipped_backends: Option<SkippedBackend>,
    pub(crate) base_members: Vec<BaseMember>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct WalkOptions<'a> {
    pub(crate) target: &'a str,
    pub(crate) direction: Directions,
    pub(crate) via: Via,
    pub(crate) depth: Option<u32>,
    pub(crate) limit: Option<usize>,
    /// Leaves out what only calls an interface or a base class.
    pub(crate) skip_via_base: bool,
    /// Only the definitions in these files.
    pub(crate) files: Option<Vec<String>>,
}

/// What a walk needs to know about where it starts, and when it ends.
struct Walk<'a> {
    db: &'a Connection,
    target: &'a Target,
    /// All definitions with the name of the target.
    namesakes: Vec<Rc<Definition>>,
    /// The definitions that are meant, if they are a property.
    property: Option<Vec<Rc<Definition>>>,
    /// Someone picked one of several definitions.
    is_scoped: bool,
    depth_limit: u32,
    row_cap: usize,
    skip_via_base: bool,
}

impl Walk<'_> {
    /// The definitions that are asked for.
    fn definitions(&self) -> Vec<Rc<Definition>> {
        if let Some(property) = &self.property {
            return property.clone();
        }
        let is_target = target::picks(self.target);
        self.namesakes.iter().filter(|one| is_target(one)).cloned().collect()
    }
}

/// Like [`walk_impact`], but without more rows than the limit allows.
pub(crate) fn find_walked_impact(
    db: &Connection,
    options: &WalkOptions,
) -> Result<WalkedImpact, Problem> {
    let limit = options.limit.unwrap_or(DEFAULT_LIMIT);
    let (mut walked, _) = walk_impact(db, options)?;
    walked.matches.truncate(limit);
    Ok(walked)
}

pub(crate) fn walk_impact<'db>(
    db: &'db Connection,
    options: &WalkOptions,
) -> Result<(WalkedImpact, Option<CallerWalk<'db>>), Problem> {
    let depth = options.depth.unwrap_or(DEFAULT_DEPTH);
    let depth_limit = if depth == 0 { UNBOUNDED } else { depth };
    let limit = options.limit.unwrap_or(DEFAULT_LIMIT);
    let is_scoped = options.files.is_some();
    let found = target::find_target(db, options.target, options.files.as_deref())?;
    let target = found.target;
    let (via, skipped_backends) = backends(options.via, target.kind);
    let walk = Walk {
        db,
        target: &target,
        namesakes: found.namesakes,
        property: found.property,
        is_scoped: is_scoped || target.member_of.is_some(),
        depth_limit,
        row_cap: limit.saturating_add(1),
        skip_via_base: options.skip_via_base,
    };

    let directions: &[Direction] = match options.direction {
        Directions::Up => &[Direction::Up],
        Directions::Down => &[Direction::Down],
        Directions::Both => &[Direction::Up, Direction::Down],
    };
    let mut nodes = Vec::new();
    let mut callers = None;
    for direction in directions {
        for backend in via {
            match (backend, direction) {
                (Backend::Calls, Direction::Up) => {
                    let mut found = callers::walk_callers(db, &walk)?;
                    let targets: Vec<_> = found.file_of_target.keys().copied().collect();
                    nodes.append(&mut found.nodes);
                    nodes.extend(find_subtypes(db, &targets, depth_limit)?);
                    callers = Some(found);
                }
                (Backend::Calls, Direction::Down) => nodes.extend(callees::walk_callees(&walk)?),
                (Backend::Dependencies | Backend::Imports, _) => {
                    nodes.extend(files::walk_files(&walk, *backend, *direction)?);
                }
            }
        }
    }
    let max_depth_reached = nodes.iter().map(|node| node.depth).max().unwrap_or(0);
    let matches = in_order(nodes);
    let terminated_by = if matches.len() > limit {
        Termination::Limit
    } else if max_depth_reached >= depth_limit {
        Termination::Depth
    } else {
        Termination::Exhausted
    };
    let mut warnings = Vec::from_iter(crate::answer::notes::unfollowed_warning(&matches));
    if matches.is_empty() {
        let coverage =
            ResolutionCoverage::read(db, target.matched_in.first().unwrap_or(&target.name))?;
        warnings.extend(coverage.and_then(|coverage| coverage.graph_empty_warning()));
    }
    drop(walk);
    let walked = WalkedImpact {
        warning: (!warnings.is_empty()).then(|| warnings.join(" ")),
        target,
        direction: options.direction,
        via,
        depth_limit: depth,
        matches,
        max_depth_reached,
        terminated_by,
        skipped_backends,
        base_members: callers
            .as_mut()
            .map_or_else(Vec::new, |callers| std::mem::take(&mut callers.base_members)),
    };
    Ok((walked, callers))
}

/// Certain and near rows first, and each row once.
fn in_order(mut nodes: Vec<WalkedNode>) -> Vec<WalkedNode> {
    let name = |node: &WalkedNode| node.name.clone().unwrap_or_default();
    nodes.sort_by(|a, b| {
        a.uncertainty()
            .cmp(&b.uncertainty())
            .then(a.depth.cmp(&b.depth))
            // `down` comes before `up` in the alphabet.
            .then((a.direction == Direction::Up).cmp(&(b.direction == Direction::Up)))
            .then_with(|| locale_compare(&a.file_path, &b.file_path))
            .then_with(|| locale_compare(&name(a), &name(b)))
            .then(a.line_start.unwrap_or(0).cmp(&b.line_start.unwrap_or(0)))
    });
    let mut seen = FxHashSet::default();
    nodes.retain(|node| {
        seen.insert((
            group_of(node.edge) == Group::Subtypes,
            node.direction == Direction::Up,
            node.kind == Kind::File,
            node.name.clone(),
            node.file_path.clone(),
            node.line_start,
        ))
    });
    nodes
}

fn backends(via: Via, kind: Kind) -> (&'static [Backend], Option<SkippedBackend>) {
    let skipped = |backend, reason| (&[][..], Some(SkippedBackend { backend, reason }));
    match (via, kind) {
        (Via::All | Via::Calls, Kind::Symbol) => (&[Backend::Calls], None),
        (Via::All, Kind::File) => (&[Backend::Dependencies, Backend::Imports], None),
        (Via::Dependencies, Kind::File) => (&[Backend::Dependencies], None),
        (Via::Imports, Kind::File) | (_, Kind::Package) => (&[Backend::Imports], None),
        (Via::Calls, Kind::File) => {
            skipped(Backend::Calls, "calls table is symbol-level; target resolved to a file")
        }
        (Via::Dependencies, Kind::Symbol) => skipped(
            Backend::Dependencies,
            "dependencies table is file-level; target resolved to a symbol",
        ),
        (Via::Imports, Kind::Symbol) => {
            skipped(Backend::Imports, "imports table is file-level; target resolved to a symbol")
        }
    }
}

/// How many rows there are of each kind, by the kind that comes first.
pub(crate) fn count_kinds(nodes: &[WalkedNode]) -> IndexMap<Kind, usize> {
    let mut counts = IndexMap::new();
    for node in nodes {
        *counts.entry(node.kind).or_default() += 1;
    }
    counts
}
