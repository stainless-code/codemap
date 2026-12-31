use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::not_checked::SameName;
use super::places::name_places;
use super::{BareCall, Counts, StepCall, WalkStep};
use crate::java_calls;
use crate::languages::Languages;
use crate::place::Place;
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

fn uses_of_name(languages: Languages, others: &str) -> String {
    format!(
        include_str!("uses_of_name.sql"),
        is_of_replaceable_member = IS_OF_REPLACEABLE_MEMBER,
        limit = MAX_COUNTED + 1,
        in_same_language = languages.condition("f.path") + others,
    )
}

/// Uses of a name as `.name`, of which nobody knows whose member it is.
#[derive(Debug, Default)]
pub(super) struct Uses {
    pub(super) count: usize,
    /// Those that are calls.
    pub(super) calls: Vec<i64>,
    places: Vec<Place>,
}

#[derive(Debug, Default)]
pub(super) struct UsesOfNames(pub(super) IndexMap<String, Uses>);

impl UsesOfNames {
    pub(super) fn find<'a>(
        db: &Connection,
        languages: Languages,
        steps: impl Iterator<Item = &'a WalkStep>,
        unknown_bare_calls: &IndexMap<i64, BareCall>,
        known_references: &[i64],
        known_calls: &IndexSet<i64>,
    ) -> rusqlite::Result<Self> {
        let mut wanted: IndexMap<&str, bool> = IndexMap::new();
        let steps: Vec<_> = steps.collect();
        let methods = steps.iter().map(|step| (&*step.ids, &*step.name, &*step.file_path));
        let without_others = java_calls::condition(db, methods)?;
        for step in steps {
            *wanted.entry(&step.name).or_default() |= step.may_replace_others;
        }
        let params = [json(known_references), json(known_calls), json(&wanted)];
        let found: Vec<(String, String)> =
            rows(db, &uses_of_name(languages, &without_others), params, |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
        let mut uses = IndexMap::new();
        for (name, found) in found {
            let found: Vec<(Option<i64>, String, u32)> =
                serde_json::from_str(&found).expect("a list that SQLite wrote");
            let mut of_name = Uses { count: found.len(), ..Uses::default() };
            for (call_id, file_path, line_start) in found {
                of_name.calls.extend(call_id);
                of_name.places.push(Place { file_path, line_start });
            }
            uses.insert(name, of_name);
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
    pub(super) fn others(
        &self,
        placed_calls: &Counts,
        passed_on: &FxHashMap<String, Vec<Place>>,
    ) -> Vec<SameName> {
        let other_uses = |(name, uses): (&String, &Uses)| {
            let same_name = |uses, more_uses, places: &[Place]| SameName {
                name: name.clone(),
                uses,
                more_uses,
                places: name_places(places.iter().collect::<IndexSet<_>>().into_iter()).0,
            };
            if uses.count > MAX_COUNTED {
                return Some(same_name(MAX_COUNTED, true, &[]));
            }
            let passed_on = passed_on.get(name).map_or(&[][..], Vec::as_slice);
            let placed = placed_calls.get(name).copied().unwrap_or(0);
            let others = (uses.count + passed_on.len()).checked_sub(placed);
            let others = others.filter(|others| *others > 0)?;
            // Otherwise it isn't known which of them the answer has already.
            let places = [&uses.places, passed_on].concat();
            let are_known = others == places.len() && others <= FEW;
            Some(same_name(others, false, if are_known { &places } else { &[] }))
        };
        self.0.iter().filter_map(other_uses).collect()
    }
}

const PASSED_ON_FROM_OBJECT: &str = include_str!("passed_on_from_object.sql");

/// `const { save } = store`, and then `save` as a value. `in_texts` are the lines of texts
/// that may mean the first target.
pub(super) fn find_passed_on_from_object(
    db: &Connection,
    targets: &[&WalkStep],
    in_texts: Vec<Place>,
) -> rusqlite::Result<FxHashMap<String, Vec<Place>>> {
    let in_objects = targets.iter().filter(|step| step.is_in_object());
    let names: IndexSet<_> = in_objects.map(|step| &*step.name).collect();
    let ids: Vec<_> = targets.iter().flat_map(|step| &step.ids).collect();
    let uses: Vec<(String, Place)> =
        rows(db, PASSED_ON_FROM_OBJECT, [json(&names), json(&ids)], |row| {
            Ok((row.get(0)?, Place::read(row, 2)?))
        })?;
    let mut found: FxHashMap<String, Vec<Place>> = FxHashMap::default();
    for (name, place) in uses {
        found.entry(name).or_default().push(place);
    }
    if let Some(target) = targets.first().filter(|_| !in_texts.is_empty()) {
        found.entry(target.name.clone()).or_default().extend(in_texts);
    }
    Ok(found)
}
