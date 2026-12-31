//! What an answer can't promise, in words.

use indexmap::IndexSet;

use crate::conditions::ConditionalImport;
use crate::coverage::ResolutionCoverage;
use crate::line_code::LeftOut;
use crate::place::Place;
use crate::possible_calls::{ModulePassedOn, NotChecked, OutsideCaller, PossibleCalls};
use crate::properties::PropertyUses;
use crate::walk::{Target, WalkedNode};
use crate::words::{by_count, count, name_paths};

pub(crate) const MAX_CLASSES_PER_BASE_MEMBER: u32 = 5;

const PLACES_NAMED: usize = 3;

pub(crate) const SKIPPED_BASES: &str =
    "Callers that call an interface or a base class are left out (`skip_via_base`).";

/// Nothing if no place may call the target itself.
pub(crate) fn direct_callers_warning(calls: &PossibleCalls) -> Option<String> {
    let PossibleCalls { direct, direct_lines, places, .. } = calls;
    let shown = &places[..places.len().min(PLACES_NAMED).min(*direct)];
    let named: Vec<_> = shown
        .iter()
        .map(|place| format!("`{}` in {}{}", place.callee_name, place.place, place.also()))
        .collect();
    let lines_shown: usize = shown.iter().map(|place| 1 + place.more_lines.len()).sum();
    let more = match direct_lines - lines_shown {
        0 => String::new(),
        more => format!(" and {more} more"),
    };
    (*direct > 0).then(|| {
        format!(
            "{} may call it, codemap can't tell: {}{more}. Look at {}.",
            count(*direct_lines, "more place"),
            named.join(", "),
            by_count(*direct_lines, "it", "them")
        )
    })
}

pub(super) fn missing_callers_warnings(calls: &PossibleCalls) -> Vec<String> {
    let PossibleCalls { lines, direct_lines, .. } = calls;
    let mut warnings = Vec::from_iter(direct_callers_warning(calls));
    if lines > direct_lines {
        warnings.push(format!(
            "Further up, callers may be missing: {} may call a function that leads here (`possible_calls`).",
            count(lines - direct_lines, "place")
        ));
    }
    warnings
}

pub(super) fn asked_by_name(asked: &ModulePassedOn) -> String {
    let first = asked.places.first().map_or("", |place| place.split(',').next().unwrap_or(""));
    let lead = if asked.uses == 1 { ":" } else { ", first" };
    let lines = count(asked.uses, "line");
    format!("{lines} may ask for it by its name, as `getattr` or a template does{lead} {first}")
}

/// What of `not_checked` is about the target itself. `created_by` are the
/// functions in the answer that make it, with their files.
pub(crate) fn unchecked_of_target(
    name: &str,
    not_checked: &NotChecked,
    created_by: &[(&str, &str)],
) -> Vec<String> {
    let mut facts = Vec::new();
    for passed_on in not_checked.module_passed_on.iter().filter(|one| one.name == name) {
        let first =
            passed_on.places.first().map_or("", |place| place.split(',').next().unwrap_or(""));
        let how = match (passed_on.uses, passed_on.only_tests) {
            (1, false) => format!("in {first}"),
            (1, true) => format!("in {first}, a test file"),
            (uses, false) => format!("in {uses} lines, first {first}"),
            (uses, true) => format!("in {uses} lines, all in test files, first {first}"),
        };
        facts.push(format!("the whole module or object with `{name}` is passed on {how}"));
    }
    // Who gets a default export says more than that it can't be followed.
    let is_passed_on = not_checked.module_passed_on.iter().any(|one| one.name == name);
    let held = not_checked.in_unnamed_objects.iter().filter(|_| !is_passed_on);
    for held in held.filter(|one| one.name == name) {
        let first = held.places.first().map_or("", String::as_str);
        facts.push(format!(
            "codemap can't follow the object that holds `{name}` in {first}, and whoever gets it can call the function"
        ));
    }
    for taken in not_checked.taken_from_unknown_files.iter().filter(|one| one.name == name) {
        let first = taken.places.first().map_or("", String::as_str);
        facts.push(format!(
            "{} may take it out of a file whose path is only known when the code runs, first {first}",
            count(taken.uses, "line")
        ));
    }
    facts
        .extend(not_checked.asked_by_name.iter().filter(|one| one.name == name).map(asked_by_name));
    let from_outside = not_checked.outside_callers.iter().filter(|one| one.name == name);
    facts.extend(from_outside.map(OutsideCaller::sentence));
    for same_name in not_checked.same_name.iter().filter(|one| one.name == name) {
        let places = if same_name.places.is_empty() {
            String::new()
        } else {
            format!(", in {}", same_name.places.join(", "))
        };
        facts.push(format!(
            "{}{} of the name `{name}` {} on objects codemap doesn't know{places}",
            if same_name.more_uses { "more than " } else { "" },
            count(same_name.uses, "use"),
            by_count(same_name.uses, "is", "are")
        ));
    }
    for creator in &not_checked.creators {
        if created_by.contains(&(&*creator.name, &*creator.place.file_path)) {
            facts.push(format!(
                "`{}` in {} creates an object with it, whose calls codemap doesn't follow",
                creator.name, creator.place
            ));
        }
    }
    match &not_checked.own_versions[..] {
        [] => {}
        [version] => facts.push(format!(
            "{} of its version `{}` in {} {} listed, first {}",
            count(version.calls, "call"),
            version.name,
            version.place,
            by_count(version.calls, "isn't", "aren't"),
            version.first_call
        )),
        [version, ..] => facts.push(format!(
            "the calls of its versions in {} classes aren't listed, such as `{}` in {}",
            not_checked.own_versions.len() + not_checked.more_own_versions,
            version.name,
            version.place
        )),
    }
    for imports in not_checked.in_components.iter().filter(|one| one.name == name) {
        facts.push(format!(
            "{} whose calls codemap doesn't read {} it, first {}",
            count(imports.files, "file"),
            by_count(imports.files, "imports", "import"),
            imports.first_import
        ));
    }
    for imports in not_checked.imports_to_no_file.iter().filter(|one| one.name == name) {
        facts.push(format!(
            "{} {} its name from a path that leads to no file, first {}",
            count(imports.files, "file"),
            by_count(imports.files, "imports", "import"),
            imports.first_import
        ));
    }
    for imports in not_checked.conditional_imports.iter().filter(|one| one.name == name) {
        facts.push(format!(
            "{} {} it only under the condition `{}`, first {}",
            count(imports.files, "file"),
            by_count(imports.files, "imports", "import"),
            imports.condition,
            imports.first_import
        ));
    }
    facts
}

/// For a file: who imports it only under a condition of a `package.json`.
pub(super) fn conditional_importers_note(imports: &[ConditionalImport]) -> Option<String> {
    let first = imports.first()?;
    let files: IndexSet<_> = imports.iter().map(|import| &import.place.file_path).collect();
    let conditions: IndexSet<_> =
        imports.iter().map(|import| format!("`{}`", import.condition)).collect();
    let conditions = Vec::from_iter(conditions);
    Some(format!(
        "{} {} this file only under the {} {}, first {}.",
        count(files.len(), "file"),
        by_count(files.len(), "imports", "import"),
        by_count(conditions.len(), "condition", "conditions"),
        conditions.join(", "),
        first.place
    ))
}

/// `missing` is what nobody found.
pub(super) fn unchecked_note(facts: &[String], may_miss_one: bool, missing: &str) -> String {
    let start = if may_miss_one {
        "Not checked either:".to_owned()
    } else {
        format!("No {missing} was found, but")
    };
    format!("{start} {} (`not_checked`).", facts.join(", and "))
}

/// For a constant or a type.
pub(super) fn unread_uses_note(name: &str, not_checked: &NotChecked) -> String {
    let facts = unchecked_of_target(name, not_checked, &[]);
    format!("Uses may be missing: {} (`not_checked`).", facts.join(", and "))
}

/// Nothing if no line uses the name for another class.
pub(super) fn uses_of_others_note(name: &str, found: &PropertyUses) -> Option<String> {
    let others = found.lines_of_other_classes;
    let line = if found.uses.is_empty() { "line" } else { "more line" };
    (others > 0).then(|| {
        format!(
            "{} {} the name `{name}` for another class and {} left out.",
            count(others, line),
            by_count(others, "uses", "use"),
            by_count(others, "is", "are")
        )
    })
}

pub(super) fn private_namesakes_note(target: &Target) -> Option<String> {
    let files = &target.also_private_in;
    (!files.is_empty()).then(|| {
        let (name, files) = (&target.name, name_paths(files));
        format!("The private `#{name}` in {files} is another property and not covered.")
    })
}

pub(super) fn private_property_note(target: &Target) -> String {
    let place = match &target.matched_in[..] {
        [file] => format!(" --in \"{file}\""),
        _ => String::new(),
    };
    format!("To find them: `codemap search \"#{}\"{place}`.", target.name)
}

pub(super) fn object_keys_note(name: &str) -> String {
    format!(
        "Lines that build an object with `{name}: …` are not listed. To find them: `codemap search -w \"{name}:\"`."
    )
}

/// What the list of tags that set a prop doesn't have: `spreads` are the tags with
/// `v-bind="rest"`, `handed_on` places such as `import("./Shop.vue")`.
pub(super) fn props_note(name: &str, file: &str, spreads: &[Place], handed_on: &[Place]) -> String {
    let mut notes = Vec::new();
    if let Some(first) = spreads.first() {
        let tags = count(spreads.len(), "more tag");
        let verb = by_count(spreads.len(), "passes", "pass");
        notes.push(format!("{tags} {verb} on an object that may hold `{name}`, first {first}."));
    }
    if let Some(first) = handed_on.first() {
        let places = count(handed_on.len(), "place");
        let verb = by_count(handed_on.len(), "hands", "hand");
        notes.push(format!(
            "{places} {verb} the component on, first {first}, and tags behind that are not listed."
        ));
    }
    notes.push(format!("Uses of `{name}` in {file} itself are not listed."));
    notes.join(" ")
}

pub(crate) fn unfollowed_warning(rows: &[WalkedNode]) -> Option<String> {
    let mut unfollowed = rows.iter().filter(|row| row.not_followed);
    let first = unfollowed.next()?;
    let more = match unfollowed.count() {
        0 => String::new(),
        more => format!(", and {more} more like it"),
    };
    let name = first.name.as_deref().unwrap_or_default();
    let file = &first.file_path;
    Some(format!(
        "The walk ends at `{name}` in {file}{more}, see `not_followed`: more than {MAX_CLASSES_PER_BASE_MEMBER} classes implement what it calls, so the call says little about this one. For the callers behind such a row, run impact for it."
    ))
}

pub(super) fn left_out_code_notes(files: &[(String, LeftOut)]) -> Vec<String> {
    let note = |why, words: &str| {
        let files = files.iter().filter(|(_, left_out)| *left_out == why);
        let files: Vec<_> = files.map(|(file, _)| file).collect();
        (!files.is_empty()).then(|| {
            let files = name_paths(&files);
            format!("The code of some rows is left out, because the file {words}: {files}.")
        })
    };
    [
        note(LeftOut::Changed, "changed after the last index"),
        note(LeftOut::Gone, "is gone or can't be read"),
    ]
    .into_iter()
    .flatten()
    .collect()
}

pub(super) fn outdated_index_note(warning: &str) -> String {
    format!("The index may be outdated, so something can be missing here. {warning}")
}

pub(super) fn unresolved_subtypes_note(name: &str, found: &[(String, Place)]) -> Option<String> {
    let ((subtype, place), others) = found.split_first()?;
    let (more, verb) = match others.len() {
        0 => (String::new(), "extends or implements"),
        more => (format!(" and {more} more"), "extend or implement"),
    };
    Some(format!("`{subtype}` in {place}{more} {verb} a `{name}` that codemap can't resolve."))
}

pub(super) const OFFERED_BY_NUXT: &str = "Nuxt gives all files what this one exports, without an import, and codemap doesn't see such uses.";

pub(super) fn imported_by_itself_note(name: &str) -> String {
    format!(
        "Nuxt or `unplugin-auto-import` can make `{name}` known without an import, and codemap doesn't see such uses."
    )
}

pub(super) fn unfollowed_imports_note(
    who: &str,
    imports: usize,
    coverage: &ResolutionCoverage,
) -> String {
    let example =
        coverage.example().map_or_else(String::new, |example| format!(", such as `{example}`"));
    format!(
        "{who} may be missing: {} of the project {} to no file in the index{example}.",
        count(imports, "import"),
        by_count(imports, "leads", "lead")
    )
}
