//! The first sentences of an answer: how many, how sure, and where.

use indexmap::{IndexMap, IndexSet};
use rustc_hash::FxHashSet;

use super::groups::{DirectRows, Group, group_of};
use crate::possible_calls::NotChecked;
use crate::still_named::StillNamed;
use crate::target_kind::{NoFunction, PropertyKind};
use crate::walk::{
    CallerWalk, Direction, Directions, Edge, Kind, Termination, WalkedImpact, WalkedNode,
};
use crate::words::{by_count, count};

const DEFINITIONS_NAMED: usize = 4;
const NAMED_OF_MANY: usize = 3;

pub(super) struct Reach<'a> {
    pub(super) walk: &'a WalkedImpact,
    pub(super) rows: &'a [WalkedNode],
    pub(super) direct: &'a DirectRows<'a>,
    pub(super) tests: &'a FxHashSet<String>,
    pub(super) callers: Option<&'a CallerWalk<'a>>,
    /// `load` and `Store.load`, if both are meant.
    pub(super) labels: &'a [String],
    pub(super) is_indexed: bool,
    /// Nothing is known that could be missing.
    pub(super) is_sure: bool,
    pub(super) not_checked: Option<&'a NotChecked>,
    pub(super) no_function: Option<&'a NoFunction>,
    pub(super) still_named: Option<&'a StillNamed>,
    pub(super) are_uses_cut: bool,
}

impl Reach<'_> {
    pub(super) fn describe(&self) -> String {
        let WalkedImpact { target, direction, skipped_backends, .. } = self.walk;
        if let Some(skipped) = skipped_backends {
            return format!("Nothing to follow: {}.", skipped.reason);
        }
        let mut sentences = Vec::new();
        sentences.extend(self.definitions());
        if *direction != Directions::Down {
            if target.kind == Kind::File {
                sentences.extend(self.importers());
            } else if let Some(no_function) = self.no_function {
                sentences.extend(self.other_symbol(no_function));
            } else if let Some(kind) = target.property_kind {
                sentences.extend(self.property(kind));
            } else {
                sentences.extend(self.callers());
            }
            if target.property_kind.is_none() {
                sentences.extend(self.uses());
            }
            sentences.extend(self.still_named.map(StillNamed::sentence));
            sentences.extend(self.subtypes());
            sentences.extend(self.behind());
        }
        if *direction != Directions::Up {
            sentences.extend(self.next());
        }
        sentences.join(" ")
    }

    fn has_outside_callers(&self) -> bool {
        self.not_checked.is_some_and(|open| !open.outside_callers.is_empty())
    }

    fn file_of_target(&self, id: i64) -> Option<&String> {
        self.callers?.file_of_target.get(&id)
    }

    fn name(&self) -> String {
        self.walk.target.label()
    }

    /// Which files define the name, if more than one does.
    fn definitions(&self) -> Option<String> {
        let files = &self.walk.target.matched_in;
        if files.len() < 2 {
            return self.namesakes_in(files.first()?);
        }
        let mut callers: IndexMap<&str, usize> = files.iter().map(|file| (&**file, 0)).collect();
        for row in self.direct.of(Group::Certain) {
            let ids = row.calls.iter().flat_map(|calls| &calls.callee_ids);
            let called: FxHashSet<_> = ids.filter_map(|id| self.file_of_target(*id)).collect();
            for (file, amount) in &mut callers {
                *amount += usize::from(called.iter().any(|called| called == file));
            }
        }
        let mut callers: Vec<_> = callers.into_iter().collect();
        callers.sort_by_key(|(_, amount)| std::cmp::Reverse(*amount));
        let has_callers = callers[0].1 > 0;
        let named = if callers.len() <= DEFINITIONS_NAMED { callers.len() } else { NAMED_OF_MANY };
        let (named, others) = callers.split_at(named);
        let named: Vec<_> = named
            .iter()
            .map(|(file, amount)| {
                if has_callers {
                    format!("{file} ({})", count(*amount, "caller"))
                } else {
                    (*file).to_owned()
                }
            })
            .collect();
        let in_others = others.iter().map(|(_, amount)| amount).sum();
        let more = match (others.len(), in_others) {
            (0, _) => String::new(),
            (files, 0) => format!(" and {}", count(files, "more file")),
            (files, callers) => {
                format!(" and {} ({})", count(files, "more file"), count(callers, "caller"))
            }
        };
        Some(format!(
            "{} define `{}`: {}{more}. This covers all of them, `--in <file>` picks one (`in` over MCP and HTTP).",
            count(callers.len(), "file"),
            self.name(),
            named.join(", ")
        ))
    }

    /// `load` means the function and the method of a class, if one file has both.
    fn namesakes_in(&self, file: &str) -> Option<String> {
        let (last, others) = self.labels.split_last().filter(|(_, others)| !others.is_empty())?;
        let others: Vec<_> = others.iter().map(|label| format!("`{label}`")).collect();
        let member = self.labels.iter().find(|label| label.contains('.'));
        let how = member.map_or_else(String::new, |member| {
            format!(" `impact {member}` asks for that one alone.")
        });
        Some(format!(
            "{file} has {} and `{last}`, and this covers all of them.{how}",
            others.join(", ")
        ))
    }

    fn callers(&self) -> Vec<String> {
        let name = self.name();
        let certain = self.direct.of(Group::Certain);
        let via_base = self.direct.of(Group::ViaBase).len();
        let by_name = self.direct.of(Group::ByName).len();
        let is_found = self.direct.callers() > 0;
        let mut sentences = Vec::new();
        if certain.is_empty() {
            let certain = if is_found { "certain " } else { "" };
            sentences.push(format!("`{name}` has no {certain}direct caller."));
        } else {
            let lines = |row: &&WalkedNode| row.calls.as_ref().map_or(1, |calls| calls.lines.len());
            let calls = certain.iter().map(lines).sum();
            let calls = if calls == certain.len() {
                String::new()
            } else {
                format!(" ({})", count(calls, "call"))
            };
            sentences.push(format!(
                "`{name}` has {}{calls} in {}.",
                count(certain.len(), "direct caller"),
                self.in_files(certain)
            ));
        }
        let caller = if certain.is_empty() { "caller" } else { "more caller" };
        if via_base > 0 {
            sentences.push(format!(
                "{} {} an interface or a base class of it and may run another class (`via_base`).",
                count(via_base, caller),
                by_count(via_base, "calls", "call")
            ));
        }
        if by_name > 0 {
            sentences.push(format!(
                "{} {} something with that name that codemap can't resolve, so it may be something else (`by_name`).",
                count(by_name, caller),
                by_count(by_name, "calls", "call")
            ));
        }
        if let Some(callers) = self.callers.filter(|callers| callers.is_recursive) {
            let itself = match callers.file_of_target.len() {
                1 => "It also calls itself.",
                _ => "Functions with that name also call one another or themselves.",
            };
            sentences.push(itself.to_owned());
        }
        if self.is_sure {
            let missing = if is_found { "missing one" } else { "place that may call it" };
            sentences.push(format!("codemap knows of no {missing}."));
        }
        sentences
    }

    /// A constant, a type and the like.
    fn other_symbol(
        &self,
        NoFunction { what, may_hold_function, uses, unclear }: &NoFunction,
    ) -> Vec<String> {
        let name = self.name();
        if *may_hold_function {
            if self.has_outside_callers() {
                return vec![format!("`{name}` is {what}.")];
            }
            let is_used = !uses.is_empty() || !self.direct.of(Group::Uses).is_empty();
            let missing = if is_used { "call" } else { "use" };
            return vec![format!("`{name}` is {what}, and codemap knows of no {missing} of it.")];
        }
        let files = uses.iter().map(|place| &place.file_path).collect::<FxHashSet<_>>().len();
        let what = format!("`{name}` is {what}, so nothing calls it.");
        if uses.is_empty() && self.has_outside_callers() {
            return vec![what];
        }
        vec![
            what,
            uses.first().map_or_else(
                || match &unclear[..] {
                    [] => "codemap knows of no use of it.".to_owned(),
                    [first, ..] => format!(
                        "No use of it was found, but something gets its whole module or object in {first}."
                    ),
                },
                |first| {
                    format!(
                        "{} in {} {} it, first {first}.",
                        count(uses.len(), "line"),
                        count(files, "file"),
                        by_count(uses.len(), "uses", "use")
                    )
                },
            ),
        ]
    }

    fn property(&self, kind: PropertyKind) -> Vec<String> {
        let target = &self.walk.target;
        let kind = match kind {
            PropertyKind::Property => "property",
            PropertyKind::Getter => "getter",
            PropertyKind::Setter => "setter",
            PropertyKind::GetterAndSetter => "getter and a setter",
            PropertyKind::EnumMember => "member of an enum",
        };
        let private = if target.is_private { "private " } else { "" };
        let what = format!("`{}` is a {private}{kind}", self.name());
        let callers = self.direct.callers();
        let calls = (callers > 0).then(|| {
            let call = by_count(callers, "calls", "call");
            format!("{} {call} what it holds.", count(callers, "function"))
        });
        let uses = self.direct.of(Group::Uses);
        if target.is_private {
            let end = "Only its class can use it, and codemap doesn't list its uses.";
            return [Some(format!("{what}. {end}")), calls].into_iter().flatten().collect();
        }
        if uses.is_empty() {
            return match calls {
                Some(calls) => vec![format!("{what}."), calls],
                None if self.has_outside_callers() => {
                    vec![format!("{what}.")]
                }
                None => vec![format!("{what}, and codemap knows of no use of it.")],
            };
        }
        let guesses = uses.iter().filter(|row| row.by_name).count();
        let sure = uses.len() - guesses;
        let mut sentences = vec![
            format!("{what}."),
            format!(
                "{} is used in {}{} of {}.",
                if guesses == 0 { "It" } else { "The name" },
                if self.are_uses_cut { "at least " } else { "" },
                count(uses.len(), "line"),
                self.in_files(uses)
            ),
        ];
        match (guesses, sure) {
            (0, _) => {}
            (_, 0) => sentences.push(format!(
                "Only the name fits, so {} may use another one.",
                by_count(uses.len(), "it", "they")
            )),
            _ => sentences.push(format!(
                "For {sure} of them codemap knows that {} this one, for the other{} only the name fits.",
                by_count(sure, "it uses", "they use"),
                by_count(guesses, "", "s")
            )),
        }
        sentences.extend(calls);
        sentences
    }

    fn importers(&self) -> Vec<String> {
        let name = &self.walk.target.name;
        if !self.is_indexed {
            return vec![format!("`{name}` is not in the index.")];
        }
        let importers = self.direct.of(Group::Importers);
        let (found, missing) = if importers.is_empty() {
            (format!("No file imports `{name}`."), "place that may import it")
        } else {
            let files = self.in_files(importers);
            (format!("`{name}` has direct imports in {files}."), "missing one")
        };
        let sure = self.is_sure.then(|| format!("codemap knows of no {missing}."));
        [Some(found), sure].into_iter().flatten().collect()
    }

    fn uses(&self) -> Option<String> {
        let uses = self.direct.of(Group::Uses);
        (!uses.is_empty()).then(|| {
            let lines = count(uses.len(), "line");
            let as_type = uses.iter().filter(|row| row.is_type()).count();
            let types = match uses.len() - as_type {
                _ if as_type == 0 => ".".to_owned(),
                0 => ", only as a type.".to_owned(),
                _ => format!(
                    ". {as_type} of these lines only {} it as a type.",
                    by_count(as_type, "has", "have")
                ),
            };
            format!("It is used without a call in {lines} of {}{types}", self.in_files(uses))
        })
    }

    fn in_files(&self, rows: &[&WalkedNode]) -> String {
        let files: IndexSet<_> = rows.iter().map(|row| &row.file_path).collect();
        let in_tests = files.iter().filter(|file| self.tests.contains(**file)).count();
        let all = count(files.len(), "file");
        match (in_tests, files.len()) {
            (0, _) => all,
            (1, 1) => "1 test file".to_owned(),
            (tests, files) if tests == files => format!("{files} files, all tests"),
            (1, _) => format!("{all}, 1 of them a test file"),
            (tests, _) => format!("{all}, {tests} of them test files"),
        }
    }

    fn subtypes(&self) -> Option<String> {
        let subtypes = self.direct.of(Group::Subtypes);
        if subtypes.is_empty() {
            return None;
        }
        let extending = subtypes.iter().filter(|row| row.edge == Edge::ExtendedBy).count();
        let is_behind = |row: &&WalkedNode| row.depth > 1 && group_of(row.edge) == Group::Subtypes;
        let part = |amount, one, many, what| {
            (amount > 0).then(|| format!("{amount} {} {what}", by_count(amount, one, many)))
        };
        let parts: Vec<_> = [
            part(extending, "extends", "extend", "it"),
            part(subtypes.len() - extending, "implements", "implement", "it"),
            part(
                self.rows.iter().filter(is_behind).count(),
                "more extends or implements",
                "more extend or implement",
                "one of those",
            ),
        ]
        .into_iter()
        .flatten()
        .collect();
        Some(format!("Classes and interfaces: {}.", parts.join(", ")))
    }

    /// The callers of the callers.
    fn behind(&self) -> Vec<String> {
        let is_file = self.walk.target.kind == Kind::File;
        let behind = self.rows.iter().filter(|row| {
            row.direction == Direction::Up && row.depth > 1 && group_of(row.edge) != Group::Subtypes
        });
        let depths: Vec<_> = behind.map(|row| row.depth).collect();
        let Some(steps) = depths.iter().max() else { return Vec::new() };
        let is_cut = self.walk.terminated_by == Termination::Limit;
        let end = if is_cut {
            ". The walk stopped there, because there are many"
        } else if *steps == self.walk.depth_limit {
            ", where the walk stops"
        } else {
            ""
        };
        let mut sentences = vec![format!(
            "{}{} {} behind these, up to {steps} steps away{end}.",
            if is_cut { "At least " } else { "" },
            count(depths.len(), if is_file { "more file" } else { "more caller" }),
            by_count(depths.len(), "is", "are")
        )];
        if !is_file {
            sentences.push(format!(
                "codemap doesn't know whether a caller further up runs `{}`, because it reads no conditions.",
                self.name()
            ));
        }
        sentences
    }

    /// What the target calls or imports.
    fn next(&self) -> Option<String> {
        let (group, verb, what) = match self.walk.target.kind {
            Kind::File => (Group::Imports, "imports", "file"),
            Kind::Symbol | Kind::Package => (Group::Callees, "calls", "function"),
        };
        let next = self.direct.of(group).len();
        let is_alone = self.walk.direction == Directions::Down;
        match (is_alone, next) {
            (true, 0) => Some(format!("`{}` {verb} nothing in the index.", self.name())),
            (true, _) => Some(format!("`{}` {verb} {}.", self.name(), count(next, what))),
            (false, 0) => None,
            (false, _) => Some(format!("It {verb} {}.", count(next, what))),
        }
    }
}
