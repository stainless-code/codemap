//! The facts as Markdown, for people and for a comment on a pull request.

use std::cmp::Reverse;

use codemap_impact::{PackageUpdate, Place};
use codemap_modules::imported_name;
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};

use super::facts::is_added_without_use_outside;
use super::{
    BaseCommit, ChangeFacts, ChangedPackage, DeclarationFacts, ExportChange, Files, Kind, LostUse,
    MayBeUsed, Measured, Nearest, NearestTest, PackageFileChange, RemovedDeclaration,
    UnreadLockfile, WithoutCode,
};
use crate::comment::{Part, Parts, Rows, code, fit};
use crate::cycles::ImportCycle;

pub(crate) const COMMAND: &str = "codemap changes --json";
const LISTED: usize = 3;
const NAMES_LISTED: usize = 10;

pub fn render(facts: &ChangeFacts) -> String {
    fit(&describe(facts), Some(COMMAND))
}

/// Whether there is nothing to say about the code, such as for a change of the
/// documentation.
pub(crate) fn is_without_facts(facts: &ChangeFacts) -> bool {
    let declarations = &facts.declarations;
    declarations.changed + declarations.added + declarations.removed + declarations.moved == 0
        && facts.changed_settings.as_ref().is_none_or(Vec::is_empty)
        && facts.package_names.is_empty()
        && facts.removed_exports_in_use.is_empty()
        && facts.other_versions.is_empty()
        && facts.asked_methods.is_empty()
        && facts.still_called.is_empty()
        && facts.import_cycles.is_empty()
        && facts.grown_cycles.is_empty()
        && facts.declared_packages.is_empty()
        && facts.package_updates.is_empty()
        && facts.lost_last_use.is_empty()
        && facts.unknown.not_parsed.is_empty()
        && facts.unknown.not_in_base_index.is_empty()
        && facts.unknown.unread_lockfiles.is_empty()
}

pub(crate) fn describe(facts: &ChangeFacts) -> Parts {
    let ChangeFacts { base, declarations, list, left_out, .. } = facts;
    let removed = &facts.removed_without_use_outside;
    let total = list.iter().map(|listed| 1 + methods_of(listed).len()).sum::<usize>() + left_out;
    let (short, full): (Vec<_>, Vec<_>) = list.iter().partition(|listed| {
        is_added_without_use_outside(listed.change, &listed.used_in, &listed.package_entries)
    });
    let mut sections: Vec<Part> =
        vec![describe_files(&facts.files).into(), describe_exports(facts).into()];
    let may_be_used = &facts.removed_but_may_be_used;
    if total + removed.len() + may_be_used.len() > 0 {
        let counts: Vec<String> = [
            (declarations.changed, "changed"),
            (declarations.added, "added"),
            (declarations.removed, "removed"),
            (declarations.moved, "moved"),
            (declarations.only_comments, "with changed comments only"),
        ]
        .into_iter()
        .filter(|(count, _)| *count > 0)
        .map(|(count, what)| format!("{count} {what}"))
        .collect();
        sections.push(
            format!(
                "### Declarations\n\n{}. Order: files outside this change that use it, then difference in lines. (%): functions outside of tests with a smaller value.",
                counts.join(", ")
            )
            .into(),
        );
        sections.push(list_of(full, describe_declaration));
    }
    if !short.is_empty() {
        sections.push("### Added, no use outside this change found except in tests, no package entry exports it".into());
        sections.push(list_of(short, describe_added));
    }
    if !removed.is_empty() {
        sections.push(
            format!(
                "Removed, and no file outside this change used or imported them, tests included: {}.",
                describe_removed(removed)
            )
            .into(),
        );
    }
    if !may_be_used.is_empty() {
        let lines: Vec<String> = may_be_used.iter().map(MayBeUsed::describe).collect();
        let lines = first_lines(&lines, "that may still be used").join("\n");
        sections.push(format!("Removed, but may still be used:\n\n{lines}").into());
    }
    if *left_out > 0 {
        sections.push(
            format!("Left out: {left_out} of {total} declarations. The limit -1 lists all.").into(),
        );
    }
    sections.push(describe_unknown(facts).into());
    let mut parts: Parts = vec![format!("## Changes since {}", describe_base(base)).into()];
    for section in sections {
        if !matches!(&section, Part::Text(text) if text.is_empty()) {
            parts.extend(["".into(), section]);
        }
    }
    parts
}

fn methods_of(facts: &DeclarationFacts) -> &[DeclarationFacts] {
    facts.methods.as_deref().unwrap_or_default()
}

fn describe_removed(removed: &[RemovedDeclaration]) -> String {
    let shown = removed.iter().map(|removed| {
        let name = code(&removed.name);
        match removed.methods.as_deref().unwrap_or_default().len() {
            0 => name,
            methods => format!("{name} ({})", plural(methods, "method")),
        }
    });
    let shown: Vec<String> = shown.take(NAMES_LISTED).collect();
    with_rest(&shown.join(", "), removed.len(), NAMES_LISTED)
}

fn list_of(facts: Vec<&DeclarationFacts>, describe: fn(&DeclarationFacts) -> String) -> Part {
    let lines: Vec<String> =
        facts.into_iter().map(|facts| with_methods(facts, describe(facts))).collect();
    Part::Rows(Rows { total: lines.len(), lines, command: Some(COMMAND.to_owned()) })
}

fn describe_base(BaseCommit { name, commit }: &BaseCommit) -> String {
    let short = commit.get(..8).unwrap_or(commit);
    if commit == name { short.to_owned() } else { format!("{} ({short})", code(name)) }
}

pub(crate) fn describe_cycle(ImportCycle { kind, files, path }: &ImportCycle) -> String {
    format!("import cycle ({kind}, {files} files): {}", code(path))
}

fn plural(count: usize, one: &str) -> String {
    format!("{count} {one}{}", if count == 1 { "" } else { "s" })
}

fn with_rest(shown: &str, all: usize, limit: usize) -> String {
    if all > limit { format!("{shown} +{}", all - limit) } else { shown.to_owned() }
}

fn first_of<T: ToString>(items: &[T], limit: usize) -> String {
    let shown: Vec<String> = items.iter().take(limit).map(|item| code(&item.to_string())).collect();
    with_rest(&shown.join(", "), items.len(), limit)
}

fn describe_files(files: &Files) -> String {
    let Files { changed, compared, tests, without_changed_declarations: unchanged } = files;
    if *changed == 0 {
        return "No file differs.".to_owned();
    }
    let others = changed - compared - tests;
    let mut text = format!(
        "{}: {compared} compared, {tests} in tests, {others} not compared.",
        plural(*changed, "file")
    );
    if !unchanged.is_empty() {
        text.extend([
            "\nChanged only outside of declarations: ",
            &first_of(unchanged, LISTED),
            ".",
        ]);
    }
    text
}

/// The keys in the order in which they come first.
fn group_by<T>(items: impl Iterator<Item = (String, T)>) -> IndexMap<String, Vec<T>> {
    let mut groups: IndexMap<String, Vec<T>> = IndexMap::new();
    for (key, item) in items {
        groups.entry(key).or_default().push(item);
    }
    groups
}

fn describe_exports(facts: &ChangeFacts) -> String {
    let same_names = group_by(facts.package_names.iter().map(|names| {
        let list = |what: &str, names: &[String]| {
            (!names.is_empty()).then(|| format!("{what} {}", first_of(names, NAMES_LISTED)))
        };
        let both = [list("added", &names.added), list("removed", &names.removed)];
        (both.into_iter().flatten().collect::<Vec<_>>().join("; "), &names.entry)
    }));
    let packages: Vec<String> = same_names
        .iter()
        .map(|(names, entries)| format!("Exports of {}: {names}", first_of(entries, LISTED)))
        .collect();
    let other_versions: Vec<String> = facts
        .other_versions
        .iter()
        .map(|gone| {
            let Place { file_path, line_start } = &gone.still_in;
            format!(
                "{} is removed from {}, but its package still has one in {}",
                code(&gone.name),
                code(&gone.file_path),
                code(&format!("{file_path}:{line_start}"))
            )
        })
        .collect();
    let asked_methods: Vec<String> = facts
        .asked_methods
        .iter()
        .map(|gone| {
            let Place { file_path, line_start } = &gone.interface_in;
            format!(
                "{} is removed, but the interface {} in {} asks for it. An embedded type may still have it",
                code(&gone.name),
                code(&gone.interface),
                code(&format!("{file_path}:{line_start}"))
            )
        })
        .collect();
    let still_called: Vec<String> = facts
        .still_called
        .iter()
        .map(|gone| {
            let places: Vec<String> = gone
                .places
                .iter()
                .map(|place| format!("{}:{}", place.file_path, place.line_start))
                .collect();
            let places = first_of(&places, LISTED);
            let unless = gone.unless_inherited_from.as_ref();
            let unless = unless.map_or_default(|base| format!(", unless {} has it", code(base)));
            format!("{} is removed, but still called in {places}{unless}", code(&gone.name))
        })
        .collect();
    let still_imported: Vec<String> = facts
        .removed_exports_in_use
        .iter()
        .map(|export| {
            format!(
                "{} is no longer exported by {}, but still imported by {}",
                code(&export.name),
                code(&export.file_path),
                first_of(&export.files_outside_change, LISTED)
            )
        })
        .collect();
    let cycles: Vec<String> =
        facts.import_cycles.iter().map(|cycle| format!("New {}", describe_cycle(cycle))).collect();
    let grown: Vec<String> = facts.grown_cycles.iter().map(|cycle| cycle.describe(code)).collect();
    let mut lines = Vec::new();
    if let Some(settings) = facts.changed_settings.as_ref().filter(|names| !names.is_empty()) {
        let names: Vec<String> = settings.iter().map(|name| code(name)).collect();
        lines.push(format!("- Changed settings of Codemap: {}", names.join(", ")));
    }
    lines.extend(first_lines(&packages, "other exports of packages"));
    lines.extend(first_lines(&other_versions, "declarations with another version"));
    lines.extend(first_lines(&asked_methods, "removed methods of interfaces"));
    lines.extend(first_lines(&still_called, "removed functions that are still called"));
    lines.extend(first_lines(&still_imported, "removed exports that are still imported"));
    lines.extend(first_lines(&cycles, "new import cycles"));
    lines.extend(first_lines(&grown, "old import cycles with more files"));
    let packages = describe_packages(&facts.declared_packages);
    lines.extend(first_lines(&packages, "added and removed packages"));
    lines.extend(first_lines(&describe_updates(&facts.package_updates), "updated packages"));
    lines.extend(describe_lost_uses(&facts.lost_last_use));
    lines.join("\n")
}

fn first_lines(lines: &[String], what: &str) -> Vec<String> {
    let mut shown: Vec<String> =
        lines.iter().take(NAMES_LISTED).map(|line| format!("- {line}")).collect();
    if lines.len() > shown.len() {
        shown.push(format!("- Left out: {} more, {what}", lines.len() - shown.len()));
    }
    shown
}

fn describe_packages(packages: &[ChangedPackage]) -> Vec<String> {
    let same_facts = group_by(packages.iter().map(|one| (describe_package(one), &one.name)));
    same_facts
        .iter()
        .map(|(what, names)| {
            let end = if names.len() == 1 { "" } else { "s" };
            format!("Package{end} {} {what}", first_of(names, NAMES_LISTED))
        })
        .collect()
}

/// The most imported ones first. Several folders can ask for one package.
fn describe_updates(updates: &[PackageUpdate]) -> Vec<String> {
    let mut same: Vec<(String, Vec<&PackageUpdate>)> =
        group_by(updates.iter().map(|update| (describe_update(update), update)))
            .into_iter()
            .collect();
    let importing = |updates: &[&PackageUpdate]| -> usize {
        updates.iter().map(|update| update.import_files).sum()
    };
    same.sort_by_key(|(_, updates)| (Reverse(importing(updates)), !updates[0].through.is_empty()));
    let same_facts = group_by(same.into_iter().map(|(what, updates)| {
        let named = updates.iter().flat_map(|update| &update.named_in).next();
        let facts = match (importing(&updates), named) {
            (0, Some(place)) => format!("no import found, named in {}", code(place)),
            (0, None) => "no import found".to_owned(),
            (files, _) => format!("imported by {}", plural(files, "file")),
        };
        (facts, what)
    }));
    same_facts
        .iter()
        .map(|(facts, updates)| {
            let end = if updates.len() == 1 { "" } else { "s" };
            let shown = updates.iter().take(LISTED).cloned().collect::<Vec<_>>().join(", ");
            format!("Updated package{end} {}: {facts}", with_rest(&shown, updates.len(), LISTED))
        })
        .collect()
}

/// `eventsource 5.1.7 → 5.1.9`, or through what else it changes.
fn describe_update(update: &PackageUpdate) -> String {
    let PackageUpdate { package, before, after, through, through_more, .. } = update;
    match (before, after) {
        (Some(before), Some(after)) if before != after => {
            code(&format!("{package} {before} → {after}"))
        }
        (Some(before), None) => format!("{}, which is gone", code(&format!("{package} {before}"))),
        (None, Some(after)) => format!("{}, which is new", code(&format!("{package} {after}"))),
        _ => match &through[..] {
            [] => code(package),
            [first, others @ ..] => {
                let more = match others.len() + through_more {
                    0 => String::new(),
                    more => format!(" and {more} more"),
                };
                format!("{} through {}{more}", code(package), code(first))
            }
        },
    }
}

fn describe_package(changed: &ChangedPackage) -> String {
    let same_kinds = group_by(changed.package_files.iter().map(|file| {
        (format!("{}>{}", file.kinds_before.join(","), file.kinds_now.join(",")), file)
    }));
    let steps: Vec<String> = same_kinds
        .values()
        .map(|files| {
            let paths: Vec<&str> = files.iter().map(|file| &*file.file_path).collect();
            describe_step(files[0], &first_of(&paths, 1))
        })
        .collect();
    let elsewhere = match changed.other_package_files {
        0 => String::new(),
        others => {
            let also = if changed.is_removed() { "still" } else { "also" };
            format!(", {also} in {}", plural(others, "other"))
        }
    };
    format!("{}{elsewhere}: {}", steps.join(", "), describe_imports(changed))
}

fn describe_step(
    PackageFileChange { kinds_before, kinds_now, .. }: &PackageFileChange,
    place: &str,
) -> String {
    let note = |kinds: &[String]| match kinds {
        [kind] => match &**kind {
            "devDependencies" => " (dev)",
            "optionalDependencies" => " (optional)",
            "peerDependencies" => " (peer)",
            _ => "",
        }
        .to_owned(),
        kinds => format!(" ({})", codes(kinds, ", ")),
    };
    if kinds_before.is_empty() {
        return format!("added to {place}{}", note(kinds_now));
    }
    if kinds_now.is_empty() {
        return format!("removed from {place}{}", note(kinds_before));
    }
    let without = |kinds: &[String], others: &[String]| {
        let left: Vec<String> =
            kinds.iter().filter(|kind| !others.contains(kind)).cloned().collect();
        codes(&left, " and ")
    };
    let gained = without(kinds_now, kinds_before);
    let lost = without(kinds_before, kinds_now);
    match (lost.is_empty(), gained.is_empty()) {
        (true, _) => format!("added to {gained} in {place}"),
        (_, true) => format!("removed from {lost} in {place}"),
        _ => format!("moved from {lost} to {gained} in {place}"),
    }
}

fn codes(texts: &[String], between: &str) -> String {
    texts.iter().map(|text| code(text)).collect::<Vec<_>>().join(between)
}

fn describe_imports(changed: &ChangedPackage) -> String {
    let ChangedPackage { name, import_files, undeclared_in, possible_uses, .. } = changed;
    let module = imported_name(name);
    let mut text = if *import_files == 0 {
        let there = if changed.other_package_files > 0 { " there" } else { "" };
        format!("no import found{there}")
    } else {
        let what = if module == *name { String::new() } else { format!("{} ", code(&module)) };
        let still = if changed.is_removed() { "still " } else { "" };
        format!("{what}{still}imported by {}", plural(*import_files, "file"))
    };
    if !undeclared_in.is_empty() {
        let missing = undeclared_in.len();
        let some = if missing == *import_files { String::new() } else { format!(", {missing}") };
        text.extend([&*some, " without a declaration: ", &first_of(undeclared_in, LISTED)]);
    }
    let named: Vec<String> = changed
        .named_in
        .iter()
        .flatten()
        .filter(|_| *import_files == 0)
        .map(|place| match place.line_start {
            Some(line) => format!("{}:{line}", place.file_path),
            None => place.file_path.clone(),
        })
        .collect();
    if !named.is_empty() {
        text.extend([", named in ", &first_of(&named, 1)]);
    }
    if !possible_uses.is_empty() {
        text.extend([", may be imported in ", &first_of(possible_uses, LISTED)]);
    }
    text
}

fn describe_lost_uses(lost: &[LostUse]) -> Vec<String> {
    let (unclear, sure): (Vec<_>, Vec<_>) =
        lost.iter().partition(|lost| !lost.possible_uses.is_empty());
    let (gone, tested): (Vec<_>, Vec<_>) =
        sure.into_iter().partition(|lost| lost.test_files.is_empty());
    let groups = [
        ("Lost the last use", gone),
        ("Lost the last use outside of tests", tested),
        ("Lost the last known use, but may be used in", unclear),
    ];
    groups
        .into_iter()
        .filter_map(|(what, rows)| {
            let shown: Vec<String> =
                rows.iter().take(NAMES_LISTED).map(|lost| describe_lost_use(lost)).collect();
            let shown = with_rest(&shown.join(", "), rows.len(), NAMES_LISTED);
            (!rows.is_empty()).then(|| format!("- {what}: {shown}"))
        })
        .collect()
}

fn describe_lost_use(lost: &LostUse) -> String {
    let LostUse { name, file_path, line_start, used_before, possible_uses, .. } = lost;
    let what = match (name, line_start) {
        (Some(name), Some(line)) => {
            format!("{} {}", code(name), code(&format!("{file_path}:{line}")))
        }
        _ => format!("file {}", code(file_path)),
    };
    let mut notes = Vec::new();
    if !possible_uses.is_empty() {
        notes.push(first_of(possible_uses, 1));
    }
    if used_before.files.is_empty() {
        notes.push("only tests used it".to_owned());
    }
    if !lost.package_entries.is_empty() {
        notes.push("package export".to_owned());
    }
    if lost.is_framework_entry {
        notes.push("framework entry".to_owned());
    }
    if notes.is_empty() { what } else { format!("{what} ({})", notes.join(", ")) }
}

fn place_of(facts: &DeclarationFacts) -> String {
    code(&format!("{}:{}", facts.file_path, facts.line_start))
}

fn describe_declaration(facts: &DeclarationFacts) -> String {
    let DeclarationFacts { change, name, kind, kind_before, moved_from, renamed_from, .. } = facts;
    let mut what = Vec::new();
    match change {
        Kind::Moved => {}
        Kind::Added => what.push("added".to_owned()),
        Kind::Changed => what.push("changed".to_owned()),
        Kind::Removed => what.push("removed".to_owned()),
    }
    if let Some(path) = moved_from {
        what.push(format!("moved from {}", code(path)));
    }
    if let Some(name) = renamed_from {
        what.push(format!("renamed from {}", code(name)));
    }
    if let Some(before) = kind_before.as_ref().filter(|before| *before != kind) {
        what.push(format!("was a {before}"));
    }
    if facts.signature_changed {
        what.push("other signature".to_owned());
    }
    if facts.export == ExportChange::Added && *change != Kind::Added {
        what.push("now exported".to_owned());
    }
    if facts.export == ExportChange::Removed && *change != Kind::Removed {
        what.push("no longer exported".to_owned());
    }
    let mut parts =
        vec![what.join(", "), describe_uses(facts), describe_size(facts), describe_tests(facts)];
    if !facts.package_entries.is_empty() {
        parts.push(format!("exported by {}", first_of(&facts.package_entries, LISTED)));
    }
    parts.retain(|part| !part.is_empty());
    format!("- **{}** {kind} {}: {}", code(name), place_of(facts), parts.join("; "))
}

fn with_methods(facts: &DeclarationFacts, text: String) -> String {
    let methods = methods_of(facts);
    if methods.is_empty() {
        return text;
    }
    let shown: Vec<&DeclarationFacts> =
        methods.iter().filter(|method| has_complexity(method)).take(LISTED).collect();
    let end = match shown.len() {
        0 => "",
        some if some < methods.len() => ", the most complex:",
        _ => ":",
    };
    let mut text = format!("{text}; {}{end}", plural(methods.len(), "method"));
    for method in shown {
        text.extend(["\n  - ", &describe_place_and_size(method)]);
    }
    text
}

fn describe_place_and_size(facts: &DeclarationFacts) -> String {
    let DeclarationFacts { name, kind, .. } = facts;
    format!("{} {kind} {}, {}", code(name), place_of(facts), describe_size(facts))
}

fn describe_added(facts: &DeclarationFacts) -> String {
    let mut text = format!("- {}", describe_place_and_size(facts));
    let tests = facts.used_in.test_files.len();
    if tests > 0 {
        text.extend([", used in ", &plural(tests, "test file")]);
    }
    text + &describe_possible_uses(facts)
}

fn describe_uses(facts: &DeclarationFacts) -> String {
    let uses = &facts.used_in;
    let may_be_used = !facts.possible_uses.through_unresolved.is_empty();
    let mut text = if uses.places.is_empty() && may_be_used {
        "no certain use outside of tests found".to_owned()
    } else if uses.places.is_empty() {
        "no use outside of tests found".to_owned()
    } else {
        let used = if facts.change == Kind::Removed { "was used" } else { "used" };
        let (all, outside) = (uses.places.len(), uses.files_outside_change);
        let files = match outside {
            0 => plural(all, "changed file"),
            outside if outside == all => plural(all, "unchanged file"),
            outside => format!("{all} files, {outside} unchanged"),
        };
        format!("{used} in {files}: {}", first_of(&uses.places, LISTED))
    };
    if !uses.through.is_empty() {
        text.extend([", calls of ", &first_of(&uses.through, LISTED), " included"]);
    }
    text + &describe_possible_uses(facts)
}

/// Starts with a comma, if there is anything to say.
fn describe_possible_uses(facts: &DeclarationFacts) -> String {
    let (count, first): (usize, &[Place]) = (facts.possible_uses.count, &facts.possible_uses.first);
    if count == 0 {
        return String::new();
    }
    let places =
        if count == first.len() { format!(": {}", first_of(first, LISTED)) } else { String::new() };
    let through = &facts.possible_uses.through_unresolved;
    if !through.is_empty() {
        let lead = if through.len() == 1 { "leads" } else { "lead" };
        let files = plural(count, "file");
        let through = first_of(through, LISTED);
        format!(", may be used in {files} through {through}, which {lead} to no file{places}")
    } else if matches!(&*facts.kind, "getter" | "method" | "setter") {
        format!(", {} of that name on an unknown class{places}", plural(count, "call"))
    } else {
        let take = if count == 1 { "takes" } else { "take" };
        format!(", unknown in {} that {take} the whole module{places}", plural(count, "file"))
    }
}

fn has_complexity(facts: &DeclarationFacts) -> bool {
    let Measured { base, now, .. } = &facts.cognitive_complexity.measured;
    base.unwrap_or(0) > 0 || now.unwrap_or(0) > 0
}

fn describe_size(facts: &DeclarationFacts) -> String {
    let DeclarationFacts { name, lines, cognitive_complexity: complexity, .. } = facts;
    let plain = |value: Option<i64>| value.map_or_else(|| "null".to_owned(), |v| v.to_string());
    let mut text = describe_measured("lines", lines, &plain(lines.base), &plain(lines.now));
    if has_complexity(facts) {
        let measured = &complexity.measured;
        let in_function = |value: Option<i64>, function: &Option<String>| match function {
            Some(function) if function != name => {
                format!("{} in {}", plain(value), code(function))
            }
            _ => plain(value),
        };
        let base = if complexity.base_function == complexity.now_function {
            plain(measured.base)
        } else {
            in_function(measured.base, &complexity.base_function)
        };
        let now = in_function(measured.now, &complexity.now_function);
        let measured = describe_measured("cognitive complexity", measured, &base, &now);
        text.extend([", ", &measured]);
    }
    text
}

fn describe_measured(what: &str, measured: &Measured, before: &str, after: &str) -> String {
    let Measured { base, now, position_pct } = measured;
    let share =
        position_pct.map_or_else(String::new, |percent| format!(" ({}%)", js::number(percent)));
    if base.is_none() || base == now {
        format!("{what} {after}{share}")
    } else if now.is_none() {
        format!("{what} {before}")
    } else {
        format!("{what} {before} → {after}{share}")
    }
}

fn describe_tests(facts: &DeclarationFacts) -> String {
    let test_files = &facts.used_in.test_files;
    let mut parts = Vec::new();
    if test_files.is_empty() {
        match &facts.nearest_test {
            Nearest::Unasked => {}
            Nearest::None => parts.push("no test reaches its file through imports".to_owned()),
            Nearest::Test(NearestTest { file_path, imports, in_change }) => {
                let which = if *in_change { "changed test" } else { "nearest" };
                let away = plural(*imports as usize, "import");
                parts.push(format!(
                    "no use in tests found, {which} {away} away: {}",
                    code(file_path)
                ));
            }
        }
    } else {
        let used = if facts.change == Kind::Removed { "was used" } else { "used" };
        let files = plural(test_files.len(), "test file");
        parts.push(format!("{used} in {files}: {}", first_of(test_files, 1)));
    }
    if let Some(percent) = facts.coverage_pct {
        parts.push(format!("{}% covered", js::number(percent)));
    }
    parts.join(", ")
}

fn describe_unknown(ChangeFacts { list, lost_last_use, unknown, .. }: &ChangeFacts) -> String {
    let mut lines: Vec<String> = unknown.settings.iter().map(|reason| code(reason)).collect();
    if !unknown.without_code.is_empty() {
        let types: Vec<String> = unknown
            .without_code
            .iter()
            .map(|WithoutCode { extension, files }| match &**extension {
                "" => format!("no extension {files}"),
                extension => format!("{} {files}", code(extension)),
            })
            .collect();
        lines.push(format!(
            "Changed files that aren't TypeScript or JavaScript: {}",
            types.join(", ")
        ));
    }
    for (what, files) in [
        ("Not in the index", &unknown.not_indexed),
        ("Not parsed", &unknown.not_parsed),
        ("Not in the index of the base commit", &unknown.not_in_base_index),
    ] {
        if !files.is_empty() {
            lines.push(format!("{what}: {}", first_of(files, LISTED)));
        }
    }
    for UnreadLockfile { file_path, reason } in &unknown.unread_lockfiles {
        lines.push(format!("Which packages {} changes: {reason}", code(file_path)));
    }
    if unknown.outside_project > 0 {
        let files = plural(unknown.outside_project, "changed file");
        lines.push(format!("{files} outside of this project folder"));
    }
    if !unknown.unresolved_imports.is_empty() {
        let mut sources: Vec<&str> = Vec::new();
        for import in &unknown.unresolved_imports {
            if !sources.contains(&&*import.source) {
                sources.push(&import.source);
            }
        }
        lines.push(format!("Imports that lead to no file: {}", first_of(&sources, LISTED)));
    }
    if let [first, ..] = &unknown.may_import_change[..] {
        let files: IndexSet<&str> =
            unknown.may_import_change.iter().map(|import| &*import.file_path).collect();
        lines.push(format!(
            "Imports that lead to no file and may mean a changed one, in {}, such as {} in {}",
            plural(files.len(), "file"),
            code(&first.source),
            code(&first.file_path)
        ));
    }
    if list.iter().any(|listed| !listed.package_entries.is_empty())
        || lost_last_use.iter().any(|lost| !lost.package_entries.is_empty())
    {
        lines.push("Uses of package exports outside this repository".to_owned());
    }
    if !unknown.is_coverage_measured {
        lines.push("Coverage wasn't measured".to_owned());
    }
    if lines.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = lines.iter().map(|line| format!("- {line}")).collect();
    format!("### Unknown\n\n{}", lines.join("\n"))
}
