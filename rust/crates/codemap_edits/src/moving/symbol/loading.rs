//! Whether every file still finds what it needs while it loads.
//!
//! Two files that import each other work as long as the one that loads first
//! needs nothing of the other yet. A function declaration is there before any
//! code runs, everything else isn't.

use codemap_js::oxc::semantic::SymbolId;
use rustc_hash::{FxHashMap, FxHashSet};

use super::super::answer::LeftAlone;
use super::super::plan::refuse;
use super::arriving::Target;
use super::code::{Code, Use};
use super::links::{Taken, Way};
use super::names::Names;
use super::plan::Plan;
use super::source::Leaving;
use crate::Problem;
use crate::ask::Ask;

/// An import that is there after the move, but not before it.
pub(super) struct Edge {
    pub(super) from: String,
    pub(super) to: String,
    /// The place that needs it while the file loads.
    pub(super) needed_at: Option<String>,
}

/// Which file imports which, without imports that are only for types.
struct Graph(FxHashMap<String, Vec<String>>);

impl Graph {
    fn read(ask: &Ask) -> Self {
        let mut all: FxHashMap<String, Vec<String>> = FxHashMap::default();
        let edges: Vec<(String, String)> = ask.list(
            "SELECT file_path, resolved_path FROM imports
             WHERE resolved_path IS NOT NULL AND is_type_only = 0 AND kind <> 'lazy'
             UNION SELECT file_path, re_export_resolved_path FROM exports
             WHERE re_export_resolved_path IS NOT NULL AND is_type_only = 0",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        for (from, to) in edges {
            all.entry(from).or_default().push(to);
        }
        Self(all)
    }

    fn leads(&self, from: &str, to: &str) -> bool {
        let mut seen: FxHashSet<&str> = FxHashSet::default();
        let mut open = vec![from];
        while let Some(file) = open.pop() {
            if file == to {
                return true;
            }
            if seen.insert(file) {
                open.extend(self.0.get(file).into_iter().flatten().map(String::as_str));
            }
        }
        false
    }

    fn change(&mut self, added: &[Edge], removed: &[(String, String)]) {
        for (from, to) in removed {
            if let Some(targets) = self.0.get_mut(from) {
                targets.retain(|target| target != to);
            }
        }
        for edge in added {
            self.0.entry(edge.from.clone()).or_default().push(edge.to.clone());
        }
    }
}

/// Refuses a move that breaks the loading, and names new circles that don't.
pub(super) fn check(
    ask: &Ask,
    plan: &Plan,
    sides: &Sides,
    added: &[Edge],
    removed: &[(String, String)],
) -> Result<Vec<LeftAlone>, Problem> {
    if added.is_empty() {
        return Ok(Vec::new());
    }
    let mut graph = Graph::read(ask);
    // A new file is a part of the old one.
    let before = |file: &str| {
        if plan.is_new && file == plan.to { plan.from.clone() } else { file.to_owned() }
    };
    let was_circle: Vec<bool> = added
        .iter()
        .map(|edge| {
            let (from, to) = (before(&edge.from), before(&edge.to));
            from != to && graph.leads(&from, &to) && graph.leads(&to, &from)
        })
        .collect();
    graph.change(added, removed);
    let (old, new) = (&*plan.from, &*plan.to);
    if graph.leads(old, new) && graph.leads(new, old) {
        sides.check()?;
    }
    let mut circles: Vec<LeftAlone> = Vec::new();
    for (edge, was_circle) in added.iter().zip(was_circle) {
        if was_circle || !graph.leads(&edge.to, &edge.from) {
            continue;
        }
        let is_between_both =
            [&edge.from, &edge.to].iter().all(|file| *file == old || *file == new);
        if let Some(place) = edge.needed_at.as_ref().filter(|_| !is_between_both) {
            return refuse(format!(
                "{place} needs {} while it loads, but that would import {} too, in a circle.",
                edge.to, edge.from
            ));
        }
        let is_twice = |it: &LeftAlone| it.file_path == edge.to && it.text == edge.from;
        if circles.iter().any(is_twice) {
            continue;
        }
        circles.push(LeftAlone {
            file_path: edge.from.clone(),
            line_start: 1,
            text: edge.to.clone(),
            reason:
                "the two import each other now, in a circle. Nothing needs it while the files load"
                    .to_owned(),
        });
    }
    Ok(circles)
}

/// The code of both files, before the move.
pub(super) struct Sides<'l, 'c, 's, 'a> {
    pub(super) names: &'l Names<'l>,
    pub(super) plan: &'l Plan,
    pub(super) leaving: &'l Leaving<'c, 's, 'a>,
    pub(super) target: Option<&'l Target<'c, 's, 'a>>,
}

/// A symbol in the old file, or in the one that was at the new place already.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Own {
    Old(SymbolId),
    There(SymbolId),
}

impl Sides<'_, '_, '_, '_> {
    /// Whether one file reads something of the other that isn't there yet.
    fn check(&self) -> Result<(), Problem> {
        for is_new_side in [false, true] {
            if let Some((symbol, place)) = self.reads_too_early(is_new_side) {
                let (own, other) = if is_new_side {
                    (&self.plan.to, &self.plan.from)
                } else {
                    (&self.plan.from, &self.plan.to)
                };
                return refuse(format!(
                    "{place} is needed while {own} loads, and it reads {symbol} of {other}. The two files would import each other, so {symbol} may not be there yet."
                ));
            }
        }
        Ok(())
    }

    fn code(&self, own: Own) -> (&Code<'_, '_>, SymbolId) {
        match (own, self.target) {
            (Own::There(symbol), Some(target)) => (target.code, symbol),
            (Own::Old(symbol) | Own::There(symbol), _) => (self.leaving.code, symbol),
        }
    }

    fn is_on_new_side(&self, own: Own) -> bool {
        match own {
            Own::Old(symbol) => self.leaving.symbols.contains(&symbol),
            Own::There(_) => true,
        }
    }

    /// The declaration behind a use, also through an import of the other file.
    fn declaration(&self, is_there: bool, it: &Use) -> Option<Own> {
        let symbol = it.symbol?;
        let (code, links, other) = match self.target.filter(|_| is_there) {
            Some(target) => (target.code, &target.links, &self.plan.from),
            None => (self.leaving.code, &self.leaving.links, &self.plan.to),
        };
        if !code.is_import(symbol) {
            return Some(if is_there { Own::There(symbol) } else { Own::Old(symbol) });
        }
        let links = links.iter().filter(|link| link.way == Way::Import);
        let (link, name) = links
            .flat_map(|link| link.names.iter().map(move |name| (link, name)))
            .find(|(_, name)| name.symbol == Some(symbol))?;
        let Taken::Name(name) = &name.taken else { return None };
        if self.names.led_by(code.path, link).as_ref() != Some(other) {
            return None;
        }
        if is_there {
            self.leaving.code.find(name).map(Own::Old)
        } else {
            self.target?.code.find(name).map(Own::There)
        }
    }

    fn reads_too_early(&self, is_new_side: bool) -> Option<(String, String)> {
        let mut open: Vec<(bool, &Use)> = Vec::new();
        let is_value = |it: &&Use| !it.is_type && !it.is_export;
        let old = self.leaving.code.uses.iter().filter(is_value);
        open.extend(
            old.filter(|it| it.is_while_loading && self.leaving.goes(it.statement) == is_new_side)
                .map(|it| (false, it)),
        );
        if let Some(target) = self.target.filter(|_| is_new_side) {
            let there = target.code.uses.iter().filter(is_value);
            open.extend(there.filter(|it| it.is_while_loading).map(|it| (true, it)));
        }
        let mut seen: FxHashSet<Own> = FxHashSet::default();
        while let Some((is_there, it)) = open.pop() {
            let Some(own) = self.declaration(is_there, it) else { continue };
            let (code, symbol) = self.code(own);
            if self.is_on_new_side(own) != is_new_side && !code.is_function(symbol) {
                let user = self
                    .target
                    .filter(|_| is_there)
                    .map_or(self.leaving.code, |target| target.code);
                let place = format!("{}:{}", user.path, user.line(it.span.start));
                return Some((code.name(symbol).to_owned(), place));
            }
            if !seen.insert(own) {
                continue;
            }
            let statements = code.statements_of(symbol);
            let inner = code.uses.iter().filter(is_value);
            let inner = inner.filter(|it| statements.contains(&it.statement));
            open.extend(inner.map(|it| (matches!(own, Own::There(_)), it)));
        }
        None
    }
}
