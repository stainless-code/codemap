use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::not_checked::SameName;
use super::{BareCall, Counts, StepCall, WalkStep};
use crate::languages::Languages;
use crate::sql::{json, rows};

/// Beyond this, nobody counts on.
pub(super) const MAX_COUNTED: usize = 100;
/// So few uses are worth a look at each.
pub(super) const FEW: usize = 5;

/// The receiver may be of a class that has another version of the member.
const IS_OF_REPLACEABLE_MEMBER: &str = "EXISTS (
          SELECT 1 FROM symbols m
          CROSS JOIN symbols own ON own.name = m.parent_name
            AND own.file_path = m.file_path AND own.class_scope_id = m.class_scope_id
          WHERE m.id = c.callee_symbol_id AND (own.kind = 'interface' OR EXISTS (
            SELECT 1 FROM type_heritage h WHERE h.base_symbol_id = own.id)))";

fn uses_of_name(languages: Languages) -> String {
    format!(
        include_str!("uses_of_name.sql"),
        is_of_replaceable_member = IS_OF_REPLACEABLE_MEMBER,
        limit = MAX_COUNTED + 1,
        in_same_language = languages.condition("r.file_path"),
    )
}

/// Uses of a name as `.name`, of which nobody knows whose member it is.
#[derive(Debug, Default)]
pub(super) struct Uses {
    pub(super) count: usize,
    /// Those that are calls.
    pub(super) calls: Vec<i64>,
}

#[derive(Debug, Default)]
pub(super) struct UsesOfNames(pub(super) IndexMap<String, Uses>);

impl UsesOfNames {
    pub(super) fn find<'a>(
        db: &Connection,
        steps: impl Iterator<Item = &'a WalkStep>,
        unknown_bare_calls: &IndexMap<i64, BareCall>,
        known_references: &[i64],
        known_calls: &IndexSet<i64>,
    ) -> rusqlite::Result<Self> {
        let mut wanted: IndexMap<&str, bool> = IndexMap::new();
        let steps: Vec<&WalkStep> = steps.collect();
        let languages = Languages::of(db, steps.iter().map(|step| &*step.file_path))?;
        for step in steps {
            *wanted.entry(&step.name).or_default() |= step.may_replace_others;
        }
        let params = [json(known_references), json(known_calls), json(&wanted)];
        let found: Vec<(String, String)> =
            rows(db, &uses_of_name(languages), params, |row| Ok((row.get(0)?, row.get(1)?)))?;
        let mut uses = IndexMap::new();
        for (name, call_ids) in found {
            let ids: Vec<Option<i64>> =
                serde_json::from_str(&call_ids).expect("a list that SQLite wrote");
            let count = ids.len();
            uses.insert(name, Uses { count, calls: ids.into_iter().flatten().collect() });
        }
        for (id, BareCall { name, is_from_object }) in unknown_bare_calls {
            let known: &mut Uses = uses.entry(name.clone()).or_default();
            known.calls.push(*id);
            if *is_from_object || wanted.contains_key(&**name) {
                known.count += 1;
            }
        }
        Ok(Self(uses))
    }

    pub(super) fn count(&self, name: &str) -> usize {
        self.0.get(name).map_or(0, |uses| uses.count)
    }

    pub(super) fn few_calls_from_objects(
        &self,
        steps: &[WalkStep],
        unknown_bare_calls: &IndexMap<i64, BareCall>,
    ) -> Vec<StepCall> {
        let mut found = Vec::new();
        for (step, WalkStep { name, .. }) in steps.iter().enumerate() {
            if self.count(name) > FEW {
                continue;
            }
            let calls = unknown_bare_calls.iter();
            let of_name = calls.filter(|(_, call)| call.is_from_object && call.name == *name);
            found.extend(of_name.map(|(call_id, _)| StepCall { step, call_id: *call_id }));
        }
        found
    }

    pub(super) fn add_calls(&mut self, steps: &[WalkStep], calls: &[StepCall]) {
        let mut known: IndexMap<usize, FxHashSet<i64>> = IndexMap::new();
        for StepCall { step, call_id } in calls {
            let Some((index, _, uses)) = self.0.get_full_mut(&steps[*step].name) else { continue };
            let known = known.entry(index).or_insert_with(|| uses.calls.iter().copied().collect());
            if known.insert(*call_id) {
                uses.calls.push(*call_id);
                uses.count += 1;
            }
        }
    }

    /// Uses that aren't among the possible calls.
    pub(super) fn others(&self, placed_calls: &Counts, passed_on: &Counts) -> Vec<SameName> {
        let of = |counts: &Counts, name: &String| counts.get(name).copied().unwrap_or(0);
        let other_uses = |(name, uses): (&String, &Uses)| {
            if uses.count > MAX_COUNTED {
                return Some(SameName { name: name.clone(), uses: MAX_COUNTED, more_uses: true });
            }
            let all = uses.count + of(passed_on, name);
            let others = all.checked_sub(of(placed_calls, name)).filter(|others| *others > 0)?;
            Some(SameName { name: name.clone(), uses: others, more_uses: false })
        };
        self.0.iter().filter_map(other_uses).collect()
    }
}

const PASSED_ON_FROM_OBJECT: &str = include_str!("passed_on_from_object.sql");

/// `const { save } = store`, and then `save` as a value.
pub(super) fn count_passed_on_from_object(
    db: &Connection,
    targets: &[&WalkStep],
) -> rusqlite::Result<Counts> {
    let in_objects = targets.iter().filter(|step| step.is_in_object());
    let names: IndexSet<_> = in_objects.map(|step| &*step.name).collect();
    let ids: Vec<_> = targets.iter().flat_map(|step| &step.ids).collect();
    let counts = rows(db, PASSED_ON_FROM_OBJECT, [json(&names), json(&ids)], |row| {
        Ok((row.get(0)?, row.get(1)?))
    })?;
    Ok(counts.into_iter().collect())
}
