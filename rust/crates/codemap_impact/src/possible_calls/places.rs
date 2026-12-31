use codemap_text::js::utf16_len;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

use super::names::{FEW, MAX_COUNTED, UsesOfNames};
use super::{CallerNode, Callers, Counts, StepCall, WalkStep};
use crate::place::Place;
use crate::sql::{has_rows, json, rows};

const MAX_PLACES: usize = 10;
const MAX_CHARS_OF_MORE_PLACES: u32 = 4500;
/// How many functions one place names that it may call.
const MAX_FUNCTIONS: usize = 3;

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct PossibleCalls {
    pub total: usize,
    /// Those that may call the target itself.
    pub direct: usize,
    pub places: Vec<PossibleCallPlace>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub more_places: Vec<String>,
}

/// A function whose calls may be calls of the target.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct PossibleCallPlace {
    pub caller_name: String,
    pub callee_name: String,
    #[serde(flatten)]
    pub place: Place,
    pub calls: usize,
    pub may_call: Vec<String>,
}

/// All calls of one caller that are written the same way.
pub(super) struct PlaceRow {
    step: usize,
    file_path: String,
    caller_name: String,
    caller_symbol_id: Option<i64>,
    callee_name: String,
    calls: usize,
    /// Those that aren't in the list of callers.
    open_calls: usize,
    first_open_line: Option<u32>,
    is_test: bool,
}

/// How much a place says that isn't in the answer yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Caller {
    New,
    Test,
    /// The function is in the list of callers, with another call.
    Listed,
}

/// What makes a call less likely. Compared from the first to the last field.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    is_behind_target: bool,
    caller: Caller,
    /// The object isn't called like the class.
    has_other_name: bool,
    uses_of_name: usize,
}

const PLACES: &str = include_str!("places.sql");

const IS_NAME_USED_ELSEWHERE: &str = r#"
  SELECT 1 FROM json_each(?) wanted
  WHERE EXISTS (
      SELECT 1 FROM "references" r WHERE r.name = wanted.value AND r.kind = 'member')
    OR EXISTS (
      SELECT 1 FROM import_specifiers p
      WHERE p.imported_name = wanted.value AND p.local_name != p.imported_name)
  LIMIT 1"#;

/// SQLite reads these as numbers.
#[derive(Serialize)]
struct HolderRow<'a> {
    name: &'a str,
    file_path: &'a str,
    is_class: bool,
    is_in_objects: bool,
}

#[derive(Serialize)]
struct StepRow<'a> {
    name: &'a str,
    holder: usize,
    has_few_uses: bool,
    is_listed: bool,
    may_replace_others: bool,
}

#[derive(Serialize)]
struct PassedOnRow<'a> {
    holder: usize,
    file_path: &'a str,
}

pub(super) fn find_rows(
    db: &Connection,
    steps: &[WalkStep],
    steps_in_objects: &IndexSet<usize>,
    uses_of_names: &UsesOfNames,
    passed_on: &[(usize, &str)],
    found_calls: &[StepCall],
    listed: &Callers,
) -> rusqlite::Result<Vec<PlaceRow>> {
    let has_calls =
        !found_calls.is_empty() || uses_of_names.0.values().any(|uses| !uses.calls.is_empty());
    if !has_calls {
        let names: Vec<_> = steps.iter().map(|step| &step.name).collect();
        if !has_rows(db, IS_NAME_USED_ELSEWHERE, [json(&names)])? {
            return Ok(Vec::new());
        }
    }
    let mut holders: IndexMap<(bool, &str, &str), HolderRow> = IndexMap::new();
    let mut step_rows = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        let is_class = step.holder.is_some();
        let name = step.holder.as_deref().unwrap_or(&step.name);
        let file_path = &*step.file_path;
        let is_in_objects = steps_in_objects.contains(&index);
        let holder = holders.entry((is_class, name, file_path));
        let id = holder.index();
        holder.or_insert(HolderRow { name, file_path, is_class, is_in_objects });
        let uses = uses_of_names.count(&step.name);
        step_rows.push(StepRow {
            name: &step.name,
            holder: id,
            has_few_uses: is_in_objects && uses <= FEW,
            is_listed: is_in_objects && uses <= MAX_COUNTED,
            may_replace_others: step.may_replace_others,
        });
    }
    let passed_on = passed_on
        .iter()
        .map(|(step, file_path)| PassedOnRow { holder: step_rows[*step].holder, file_path });
    let calls: IndexMap<_, _> =
        uses_of_names.0.iter().map(|(name, uses)| (name, &uses.calls)).collect();
    let params = [
        json(&holders.values().collect::<Vec<_>>()),
        json(&step_rows),
        json(&passed_on.collect::<Vec<_>>()),
        json(&calls),
        json(found_calls),
        json(&listed.calls),
        json(&listed.calls),
    ];
    rows(db, PLACES, params, |row| {
        Ok(PlaceRow {
            step: row.get(0)?,
            file_path: row.get(1)?,
            caller_name: row.get(2)?,
            caller_symbol_id: row.get(3)?,
            callee_name: row.get(4)?,
            calls: row.get(5)?,
            open_calls: row.get(6)?,
            first_open_line: row.get(7)?,
            is_test: row.get(8)?,
        })
    })
}

/// The likely callers first, and how many calls of each name they hold.
pub(super) fn rank(
    rows: Vec<PlaceRow>,
    steps: &[WalkStep],
    uses_of_names: &UsesOfNames,
    known: &Callers,
) -> (PossibleCalls, Counts) {
    let mut ranked: Vec<_> = rows
        .into_iter()
        .map(|row| {
            let step = &steps[row.step];
            let rank = Rank {
                is_behind_target: !step.is_target,
                caller: match CallerNode::new(
                    &row.file_path,
                    row.caller_symbol_id,
                    &row.caller_name,
                ) {
                    caller if known.has(&caller) => Caller::Listed,
                    _ if row.is_test => Caller::Test,
                    _ => Caller::New,
                },
                has_other_name: !is_named_like_holder(&row.callee_name, step.holder.as_deref()),
                uses_of_name: if row.callee_name.ends_with(']') {
                    0
                } else {
                    uses_of_names.count(&step.name)
                },
            };
            (rank, row)
        })
        .collect();
    ranked.sort_by(|(a_rank, a), (b_rank, b)| {
        a_rank.cmp(b_rank).then(a.first_open_line.cmp(&b.first_open_line)).then(a.step.cmp(&b.step))
    });

    let mut callers: IndexMap<CallerNode, (Rank, PossibleCallPlace)> = IndexMap::new();
    let mut placed_calls = Counts::default();
    let mut seen = FxHashSet::default();
    let mut seen_for_step = FxHashSet::default();
    for (rank, row) in ranked {
        let step = &steps[row.step];
        let caller = CallerNode::new(&row.file_path, row.caller_symbol_id, &row.caller_name);
        let written = (caller.clone(), row.callee_name.clone());
        if seen_for_step.insert((written.clone(), &*step.name)) {
            *placed_calls.entry(step.name.clone()).or_default() += row.calls;
        }
        let Some(line_start) = row.first_open_line.filter(|_| !known.is_target(&caller)) else {
            continue;
        };
        let is_new = seen.insert(written);
        let label = step.label();
        match callers.entry(caller) {
            indexmap::map::Entry::Vacant(caller) => {
                let place = PossibleCallPlace {
                    caller_name: row.caller_name,
                    callee_name: row.callee_name,
                    place: Place { file_path: row.file_path, line_start },
                    calls: row.open_calls,
                    may_call: vec![label],
                };
                caller.insert((rank, place));
            }
            indexmap::map::Entry::Occupied(mut known) => {
                let (_, known) = known.get_mut();
                if is_new {
                    known.calls += row.open_calls;
                }
                if known.may_call.len() < MAX_FUNCTIONS && !known.may_call.contains(&label) {
                    known.may_call.push(label);
                }
            }
        }
    }
    let mut places: Vec<_> = callers.into_values().collect();
    places.sort_by(|(a_rank, a), (b_rank, b)| {
        a_rank.cmp(b_rank).then_with(|| a.place.compare(&b.place))
    });
    let total = places.len();
    let direct = places.iter().filter(|(rank, _)| !rank.is_behind_target).count();
    let mut places: Vec<_> = places.into_iter().map(|(_, place)| place).collect();
    let more = places.split_off(total.min(MAX_PLACES));
    let (more_places, _) = name_places(more.iter().map(|more| &more.place));
    (PossibleCalls { total, direct, places, more_places }, placed_calls)
}

/// `store.save` for a member of `Store`.
fn is_named_like_holder(callee_name: &str, holder: Option<&str>) -> bool {
    let receiver = callee_name.rsplit('.').nth(1);
    let receiver = receiver.map(|name| name.replacen("()", "", 1).to_lowercase());
    receiver == holder.map(str::to_lowercase)
}

/// `src/a.ts:1,5` for each file, as far as it fits, and how many are left.
pub(super) fn name_places<'a>(places: impl Iterator<Item = &'a Place>) -> (Vec<String>, usize) {
    let mut lines_of: IndexMap<&str, Vec<u32>> = IndexMap::new();
    for place in places {
        lines_of.entry(&place.file_path).or_default().push(place.line_start);
    }
    let mut left = lines_of.values().map(Vec::len).sum();
    let mut named = Vec::new();
    let mut chars = 0;
    for (file, lines) in &lines_of {
        let written = lines.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        chars += utf16_len(file) + utf16_len(&written);
        if chars > MAX_CHARS_OF_MORE_PLACES {
            break;
        }
        named.push(format!("{file}:{written}"));
        left -= lines.len();
    }
    (named, left)
}
