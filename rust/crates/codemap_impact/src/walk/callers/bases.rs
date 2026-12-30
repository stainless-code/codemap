use std::rc::Rc;

use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::super::BaseMember;
use super::super::definitions::{
    By, CallSite, Definition, Remembered, find_call_sites, is_member_kind,
};
use crate::answer::notes::MAX_CLASSES_PER_BASE_MEMBER;
use crate::class_members::{ClassMembers, Member};
use crate::place::Place;
use crate::possible_calls::{CallerNode, Callers, OwnVersion};

/// A member above, and which objects can have the one that is asked for.
#[derive(Clone)]
pub(super) struct Base {
    member: Member,
    types_of_object: FxHashSet<i64>,
}

impl Base {
    pub(super) fn describe(&self) -> BaseMember {
        let Member { name, parent_name, file_path, line_start, .. } = &self.member;
        BaseMember {
            member: format!("{}.{name}", parent_name.as_deref().unwrap_or("null")),
            file_path: file_path.to_string(),
            line_start: *line_start,
        }
    }
}

pub(super) type BaseMembers = IndexMap<i64, Base>;

pub(super) struct BaseCalls<'db> {
    db: &'db Connection,
    classes: ClassMembers<'db>,
    calls_of: Remembered<i64, CallSite>,
    widespread: FxHashMap<i64, bool>,
    /// Definitions with a base that isn't known.
    pub(super) may_replace_others: FxHashSet<i64>,
    pub(super) named_members: FxHashSet<i64>,
}

impl<'db> BaseCalls<'db> {
    pub(super) fn new(db: &'db Connection) -> Self {
        Self {
            db,
            classes: ClassMembers::new(db),
            calls_of: Remembered::default(),
            widespread: FxHashMap::default(),
            may_replace_others: FxHashSet::default(),
            named_members: FxHashSet::default(),
        }
    }

    pub(super) fn add(
        &mut self,
        bases: &mut BaseMembers,
        members: &[Rc<Definition>],
    ) -> rusqlite::Result<()> {
        for one in members.iter().filter(|one| is_member_kind(&one.kind)) {
            let replaced = self.classes.replaced_by(&one.file_path, one.id)?;
            if replaced.may_replace_others {
                self.may_replace_others.insert(one.id);
            }
            for member in replaced.members {
                self.named_members.insert(member.id);
                let base = bases
                    .entry(member.id)
                    .or_insert_with(|| Base { member, types_of_object: FxHashSet::default() });
                base.types_of_object.extend(&replaced.types_of_object);
            }
        }
        Ok(())
    }

    /// Calls of the bases on an object that can have the member.
    pub(super) fn calls_through(
        &mut self,
        bases: &BaseMembers,
    ) -> rusqlite::Result<Vec<Rc<CallSite>>> {
        self.read_calls_of(bases.keys().copied())?;
        let mut calls = Vec::new();
        for (id, base) in bases {
            let reaches = |call: &&Rc<CallSite>| {
                !call.callee_name.starts_with("super.")
                    && call.receiver_symbol_id.is_none_or(|id| base.types_of_object.contains(&id))
            };
            calls.extend(self.calls_of.get(id).iter().filter(reaches).cloned());
        }
        Ok(calls)
    }

    fn read_calls_of(&mut self, ids: impl Iterator<Item = i64>) -> rusqlite::Result<()> {
        let find = |ids: &[i64]| {
            let calls = find_call_sites(self.db, By::CalleeId, ids)?;
            Ok(calls.into_iter().map(Rc::new).collect())
        };
        self.calls_of.read(ids, find, |call| call.callee_symbol_id.unwrap_or_default())
    }

    /// So many classes have the member that a call says little about one.
    pub(super) fn is_widespread(&mut self, call: &CallSite) -> rusqlite::Result<bool> {
        let Some(id) = call.callee_symbol_id else { return Ok(false) };
        if let Some(known) = self.widespread.get(&id) {
            return Ok(*known);
        }
        let is_widespread = self.classes.has_more_versions(id, MAX_CLASSES_PER_BASE_MEMBER)?;
        self.widespread.insert(id, is_widespread);
        Ok(is_widespread)
    }

    /// What classes below have in place of the targets, with its calls.
    pub(super) fn find_own_versions(
        &mut self,
        targets: &[Rc<Definition>],
        listed: &Callers,
    ) -> rusqlite::Result<Vec<OwnVersion>> {
        let mut versions: IndexMap<i64, Member> = IndexMap::new();
        for target in targets.iter().filter(|one| is_member_kind(&one.kind)) {
            for version in self.classes.called_versions_below(&target.file_path, target.id)? {
                versions.insert(version.id, version);
            }
        }
        versions.retain(|id, version| {
            !listed.has(&CallerNode::new(&version.file_path, Some(*id), &version.name))
        });
        self.read_calls_of(versions.keys().copied())?;
        let mut found = Vec::new();
        for (id, version) in versions {
            let calls = self.calls_of.get(&id).iter().filter(|call| !call.creates);
            let mut places: Vec<_> = calls
                .map(|call| Place {
                    file_path: call.file_path.clone(),
                    line_start: call.line_start,
                })
                .collect();
            places.sort_by(Place::compare);
            if let Some(first) = places.first() {
                let holder = version.parent_name.as_deref().unwrap_or("null");
                found.push(OwnVersion {
                    name: format!("{holder}.{}", version.name),
                    place: Place {
                        file_path: version.file_path.to_string(),
                        line_start: version.line_start,
                    },
                    calls: places.len(),
                    first_call: first.to_string(),
                });
            }
        }
        Ok(found)
    }
}
