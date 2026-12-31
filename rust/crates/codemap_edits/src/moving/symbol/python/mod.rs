//! `codemap move app/tools.py#save app/store.py`: gives a declaration in Python another
//! file.

mod arriving;
mod doubles;
mod fixtures;
mod leaving;
mod staying;
mod text;
mod users;
mod ways;

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use codemap_modules::paths::folder_of;
use codemap_modules::{Planned, PythonModules, Target, folders_on_search_path};
use codemap_python::StatementKind;
use codemap_text::{PYTHON_BUILTINS, count, js};

use super::super::answer::{LeftAlone, MoveAnswer};
use super::super::plan::refuse;
use super::super::python::{Code, not_installed};
use super::plan::Plan;
use super::{Changed, Done};
use crate::Problem;
use crate::ask::Ask;
use crate::moving::MoveRequest;
use crate::rename::{Look, Mentions, has_tests};
use arriving::Arriving;
use doubles::Doubles;
use leaving::{Leaving, Needs};
use staying::Staying;
use users::{Found, User, Users, taken_as_member};
use ways::Ways;

/// Which file imports which one.
type Links = BTreeSet<(String, String)>;

pub(super) fn move_symbols(
    ask: Ask,
    request: &MoveRequest,
    root: &Path,
    plan: &Plan,
) -> Result<MoveAnswer, Problem> {
    let MoveRequest { config, keeps_export, .. } = *request;
    let manifests = codemap_index::python_manifests(config);
    let on_path = folders_on_search_path(ask.db)?;
    let (from, to) = (root.join(&plan.from), root.join(&plan.to));
    let planned = if plan.is_new { Planned::with_file(&from, &to) } else { Planned::default() };
    let planned = Arc::new(planned);
    let before = PythonModules::new(root, &manifests);
    before.add_folders(on_path.clone());
    let after = planned.look(|| PythonModules::new(root, &manifests));
    after.add_folders(on_path);
    let ways = Ways { ask: &ask, root, before: &before, after: &after, planned: &planned };

    let old = Code::read(root, &plan.from)?;
    let target = if plan.is_new { None } else { Some(Code::read(root, &plan.to)?) };
    check_types_beside(root, plan)?;
    let leaving = Leaving::of(&ask, &old, plan)?;
    let needs = leaving.needs()?;
    let staying = Staying { ask: &ask, ways: &ways, leaving: &leaving, keeps_export };
    let back = staying.wanted_back();
    check_helpers(&ask, &leaving, &needs, &back, plan)?;

    let arriving = Arriving { ways: &ways, leaving: &leaving, needs: &needs, to: &plan.to };
    let mut changed: Vec<Changed> = Vec::new();
    let mut new_file = None;
    if let Some(target) = &target {
        let (edits, added) = arriving.join(target)?;
        let added = added.into_iter().map(|(at, line)| (at, String::new(), line)).collect();
        changed.push(Changed {
            path: plan.to.clone(),
            before: &target.text,
            edits,
            changes: added,
        });
    } else {
        new_file = Some(arriving.new_file()?);
    }
    let way_back = if back.is_empty() {
        None
    } else {
        let way = ways.to(&plan.from, &plan.to, ways.is_relative(&plan.from));
        let Some(way) = way else {
            return refuse(format!("no name leads from {} to {}.", plan.from, plan.to));
        };
        Some(way)
    };
    let (mut edits, gone, added) = staying.edits(way_back.as_deref());
    edits.merge_gaps();
    let gone = gone.into_iter().map(|it| (it.at, it.line, String::new()));
    let added = added.into_iter().map(|(at, line)| (at, String::new(), line));
    let changes = gone.chain(added).collect();
    changed.push(Changed { path: plan.from.clone(), before: &old.text, edits, changes });

    let users = Users { ways: &ways, leaving: &leaving, to: &plan.to };
    let Found { users, broken } = users.follow();
    check_stuck(&users, target.as_ref(), &leaving, &ways, keeps_export)?;
    let new = links_of(&ways, &leaving, &needs, &users, plan, !back.is_empty());
    check_installed(&ways, &new, plan)?;
    for user in &users {
        if !user.edits.is_empty() {
            changed.push(Changed {
                path: user.code.path.clone(),
                before: &user.code.text,
                edits: user.edits.clone(),
                changes: user.changes.clone(),
            });
        }
    }

    let known = names_from_elsewhere(&old, target.as_ref(), &users);
    let texts: Vec<(&Changed, String)> =
        changed.iter().map(|file| (file, file.edits.text(file.before))).collect();
    for (file, text) in &texts {
        check_result(&file.path, text, &known)?;
    }
    if let Some(text) = &new_file {
        check_result(&plan.to, text, &known)?;
    }
    let now = texts.iter().find(|(file, _)| file.path == plan.to).map(|(_, text)| text);
    let now = new_file.as_ref().or(now).map_or("", String::as_str);
    let all = texts.iter().map(|(file, text)| (&*file.path, &**text));
    let all = all.chain(new_file.as_ref().map(|text| (&*plan.to, &**text))).collect();
    let is_new = plan.is_new.then_some(&*plan.to);
    ways.loading(all, is_new).check(new)?;
    let mut left_alone = what_changes(&leaving, &needs, plan, now);
    left_alone.extend(nothing_left(&old, &leaving));
    left_alone.extend(no_package(root, plan));
    let mut elsewhere = mentions(&ask, &ways, &manifests, &leaving, &users, target.as_ref());
    elsewhere.extend(doubles(&ways, &manifests, &leaving, &needs, &texts));
    left_alone.extend(elsewhere.into_iter().map(|it| at_its_new_line(it, &texts)));
    left_alone.extend(broken.into_iter().map(|(file_path, line_start)| LeftAlone {
        text: file_path.clone(),
        file_path,
        line_start,
        reason: "the file has a syntax error, check its imports".to_owned(),
    }));
    let done = Done { texts: &texts, new_file, left_alone };
    done.write(ask, request, root, plan, leaving.names.iter().map(String::as_str))
}

fn doubles(
    ways: &Ways,
    manifests: &[String],
    leaving: &Leaving,
    needs: &Needs,
    texts: &[(&Changed, String)],
) -> Vec<LeftAlone> {
    let from = &leaving.code.path;
    let now = texts.iter().find(|(file, _)| file.path == *from);
    let now = now.and_then(|(file, text)| Code::of(&file.path, text.clone()));
    let mentions = Mentions {
        ask: ways.ask,
        root: ways.root,
        modules: ways.before,
        manifests,
        name: "",
        holders: &BTreeSet::from([from.clone()]),
    };
    now.map_or_default(|now| Doubles::new(ways, mentions, leaving, needs, &now).find())
}

/// The files say where something stands before the move.
fn at_its_new_line(mut it: LeftAlone, texts: &[(&Changed, String)]) -> LeftAlone {
    if let Some((file, text)) = texts.iter().find(|(file, _)| file.path == it.file_path) {
        let lines =
            file.before.split_inclusive('\n').take(it.line_start.saturating_sub(1) as usize);
        let at = file.edits.new_place(lines.map(str::len).sum());
        it.line_start = count(text[..at].matches('\n').count()) + 1;
    }
    it
}

fn nothing_left(old: &Code, leaving: &Leaving) -> Option<LeftAlone> {
    let is_import = |at: &usize| {
        let kind = old.statement(*at).kind;
        matches!(
            kind,
            StatementKind::Import
                | StatementKind::TypeImports
                | StatementKind::Future
                | StatementKind::Docstring
        )
    };
    let mut others = (0..old.layout.statements.len()).filter(|at| !is_import(at));
    others.all(|at| leaving.moved.contains(&at)).then(|| LeftAlone {
        file_path: old.path.clone(),
        line_start: 1,
        text: old.path.clone(),
        reason: "nothing is left in this file".to_owned(),
    })
}

/// A `.pyi` has the types of the `.py` beside it.
fn check_types_beside(root: &Path, plan: &Plan) -> Result<(), Problem> {
    for path in [&plan.from, &plan.to] {
        let other = path.strip_suffix('i').map_or_else(|| format!("{path}i"), str::to_owned);
        if root.join(&other).is_file() {
            return refuse(format!(
                "{other} is beside {path}, and a declaration would have to move in both."
            ));
        }
    }
    Ok(())
}

/// What stays, and only the moved code uses it.
fn check_helpers(
    ask: &Ask,
    leaving: &Leaving,
    needs: &Needs,
    back: &[String],
    plan: &Plan,
) -> Result<(), Problem> {
    if needs.helpers.is_empty() {
        return Ok(());
    }
    let path = &*leaving.code.path;
    let is_taken = |name: &str| {
        ask.has(
            "SELECT 1 FROM imports i JOIN import_specifiers s ON s.import_id = i.id
             WHERE i.resolved_path = ?1 AND s.imported_name = ?2",
            [path, name],
        )
    };
    let alone: Vec<&str> = needs
        .helpers
        .iter()
        .map(|name| &**name)
        .filter(|name| !leaving.is_left(name) && !is_taken(name))
        .collect();
    let all = |more: &[&str]| -> String {
        let names: Vec<&str> =
            leaving.names.iter().map(|name| &**name).chain(more.iter().copied()).collect();
        plan.command(&names)
    };
    if !alone.is_empty() {
        return refuse(format!(
            "only the moved code uses {} of {path}. Move them together: {}",
            alone.join(", "),
            all(&alone)
        ));
    }
    if !back.is_empty() {
        let helpers: Vec<&str> = needs.helpers.iter().map(|name| &**name).collect();
        return refuse(format!(
            "the moved code needs {} of {path}, and {path} needs {} back. Python can't load files in a circle. Move them together: {}",
            helpers.join(", "),
            back.join(", "),
            all(&helpers)
        ));
    }
    Ok(())
}

fn check_stuck(
    users: &[User],
    target: Option<&Code>,
    leaving: &Leaving,
    ways: &Ways,
    keeps_export: bool,
) -> Result<(), Problem> {
    // The old file still has the names.
    if keeps_export {
        return Ok(());
    }
    let mut stuck: Vec<String> = users.iter().flat_map(|user| user.stuck.iter().cloned()).collect();
    if let Some(target) = target {
        let old = &*leaving.code.path;
        for member in &target.places.members {
            if leaving.has(target.at(&member.place)) {
                let find =
                    |module: &str| ways.leads(&target.path, module, old).then(|| old.to_owned());
                if crate::rename::module_of_object(&target.text, &target.places, member, &find)
                    .is_some()
                {
                    stuck.push(taken_as_member(target, member));
                }
            }
        }
    }
    super::users::check_stuck(&stuck, false)
}

/// Imports that come, as far as they run while a file loads.
fn links_of(
    ways: &Ways,
    leaving: &Leaving,
    needs: &Needs,
    users: &[User],
    plan: &Plan,
    comes_back: bool,
) -> Links {
    let old = &*leaving.code.path;
    let link = |from: &str, to: &str| (from.to_owned(), to.to_owned());
    let mut new: Links = users
        .iter()
        .filter(|user| user.loads)
        .map(|user| link(&user.code.path, &plan.to))
        .collect();
    if comes_back {
        new.insert(link(old, &plan.to));
    }
    if !needs.helpers.is_empty() {
        new.insert(link(&plan.to, old));
    }
    for needed in needs.imports.iter().filter(|it| !it.is_typing) {
        if let Some(path) = loaded_by(ways, old, needed.module.as_deref(), &needed.name)
            && path != plan.to
        {
            new.insert(link(&plan.to, &path));
        }
    }
    new
}

/// The file that `from module import name` or `import name` loads. A package that gives
/// a module is half done at most, and that is enough.
fn loaded_by(ways: &Ways, file: &str, module: Option<&str>, name: &str) -> Option<String> {
    let to_path = |module: &str| match ways.find(file, module) {
        Target::File(path) => Some(path),
        _ => None,
    };
    let Some(module) = module else { return to_path(name) };
    let dot = if module.ends_with('.') { "" } else { "." };
    to_path(&format!("{module}{dot}{name}")).or_else(|| to_path(module))
}

/// Names that no scope of a file binds today: those of Python, and those of an
/// `import *`.
fn names_from_elsewhere(old: &Code, target: Option<&Code>, users: &[User]) -> BTreeSet<String> {
    let files = std::iter::once(old).chain(target).chain(users.iter().map(|user| &user.code));
    let mut names: BTreeSet<String> =
        PYTHON_BUILTINS.iter().map(|name| (*name).to_owned()).collect();
    for code in files {
        let free = code.places.names.iter().filter(|it| it.scope.is_none());
        names.extend(free.map(|it| code.at(&it.place).to_owned()));
    }
    names
}

/// Each name of the new text has to come from somewhere.
fn check_result(path: &str, text: &str, known: &BTreeSet<String>) -> Result<(), Problem> {
    let Some(code) = Code::of(path, text.to_owned()) else {
        return refuse(format!("{path} would have a syntax error."));
    };
    let lost = code
        .places
        .names
        .iter()
        .find(|it| it.scope.is_none() && !known.contains(code.at(&it.place)));
    lost.map_or(Ok(()), |it| {
        refuse(format!("{path} would use {}, which it doesn't have.", code.at(&it.place)))
    })
}

/// A new folder beside packages, without a file that makes it one.
fn no_package(root: &Path, plan: &Plan) -> Option<LeftAlone> {
    let init = |folder: &str| format!("{folder}/__init__.py");
    let folder = folder_of(&plan.to);
    let is_beside = root.join(init(folder_of(folder))).is_file();
    let is_new = plan.is_new && !root.join(folder).is_dir();
    (is_new && is_beside).then(|| LeftAlone {
        file_path: plan.to.clone(),
        line_start: 1,
        text: folder.to_owned(),
        reason: format!("the new folder has no __init__.py, as {} has", folder_of(folder)),
    })
}

/// What does something else in the new file than in the old one.
fn what_changes(leaving: &Leaving, needs: &Needs, plan: &Plan, text: &str) -> Vec<LeftAlone> {
    let code = leaving.code;
    // The code is the same, so its first line leads to the others.
    let line_of = |at: usize| {
        let statement = code.statement_at(at).map_or(at, |own| code.statement(own).place.start);
        let first = code.text[statement..].split('\n').next().unwrap_or_default();
        let start = text.find(first).unwrap_or(0);
        let own = count(text[..start].matches('\n').count());
        own + 1 + code.line(at) - code.line(statement)
    };
    let left = |at: usize, text: String, reason: String| LeftAlone {
        file_path: plan.to.clone(),
        line_start: line_of(at),
        text,
        reason,
    };
    let mut all = Vec::new();
    for it in leaving.moved.iter().map(|at| code.statement(*at)) {
        if it.has_effects && it.adds_to.is_none() {
            let line = code.at(&it.place).split('\n').next().unwrap_or_default();
            let reason = format!("it runs when this file loads now, not {}", plan.from);
            all.push(left(it.place.start, js::trim(line).to_owned(), reason));
        }
        let is_test = |name: &&std::ops::Range<usize>| {
            let name = code.at(name);
            name.starts_with("test") || name.starts_with("Test")
        };
        if let Some(name) = it.names.iter().find(is_test)
            && has_tests(&plan.from)
            && !has_tests(&plan.to)
        {
            let reason = "pytest doesn't look for tests in this file".to_owned();
            all.push(left(name.start, code.at(name).to_owned(), reason));
        }
    }
    for at in &needs.of_the_file {
        let rest = &code.text[*at..];
        let end = rest.find(|c: char| c != '_' && !c.is_alphanumeric()).unwrap_or(rest.len());
        let reason = format!("it says something else here than in {}", plan.from);
        all.push(left(*at, rest[..end].to_owned(), reason));
    }
    all
}

/// Whoever installs the project gets a file, but not the one that it needs now.
fn check_installed(ways: &Ways, new: &Links, plan: &Plan) -> Result<(), Problem> {
    // The moved code needed the same files before.
    let is_old = |from: &String| *from == plan.to && ways.is_installed(&plan.from);
    let needy = new
        .iter()
        .find(|(from, to)| ways.is_installed(from) && !ways.is_installed(to) && !is_old(from));
    needy.map_or(Ok(()), |(from, to)| not_installed(from, to))
}

fn mentions(
    ask: &Ask,
    ways: &Ways,
    manifests: &[String],
    leaving: &Leaving,
    users: &[User],
    target: Option<&Code>,
) -> Vec<LeftAlone> {
    let holders = BTreeSet::from([leaving.code.path.clone()]);
    let mut found: BTreeMap<(String, u32), LeftAlone> = BTreeMap::new();
    let files: Vec<(&Code, bool)> = std::iter::once((leaving.code, true))
        .chain(target.map(|code| (code, true)))
        .chain(users.iter().map(|user| (&user.code, !user.is_done || user.loads)))
        .collect();
    for name in &leaving.names {
        let mentions = Mentions {
            ask,
            root: ways.root,
            modules: ways.before,
            manifests,
            name,
            holders: &holders,
        };
        let is_known = |code: &Code, at: usize| {
            code.places.names.iter().any(|it| it.place.start == at)
                || code.path == leaving.code.path && leaving.goes(at)
        };
        for (code, is_related) in &files {
            let look = Look {
                path: &code.path,
                text: &code.text,
                lines: &code.lines,
                places: Some(&code.places),
                is_known: &|at| is_known(code, at),
                is_related: *is_related,
            };
            for place in mentions.in_file(&look) {
                let line = u32::try_from(place.line_start).unwrap_or(1);
                found.entry((place.file_path.clone(), line)).or_insert_with(|| LeftAlone {
                    file_path: place.file_path,
                    line_start: line,
                    text: name.clone(),
                    reason: place.reason.unwrap_or_default(),
                });
            }
        }
        for place in mentions.in_manifests() {
            let line = u32::try_from(place.line_start).unwrap_or(1);
            found.entry((place.file_path.clone(), line)).or_insert_with(|| LeftAlone {
                file_path: place.file_path,
                line_start: line,
                text: name.clone(),
                reason: place.reason.unwrap_or_default(),
            });
        }
    }
    found.into_values().collect()
}
