//! `codemap move a.ts#name b.ts`: gives a declaration another file. Its imports
//! come along, and everybody who imports it follows.

mod arriving;
mod code;
mod edits;
mod links;
mod loading;
mod mentions;
mod names;
mod pieces;
mod plan;
mod python;
mod source;
mod staying;
mod taken;
mod users;

use std::collections::BTreeSet;
use std::path::Path;

use codemap_js::{Allocator, Source};
use codemap_modules::{Planned, split_ending};
use codemap_project::paths;
use codemap_text::{count, hash, js};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::MoveRequest;
use super::answer::{ChangedName, LeftAlone, MoveAnswer, MoveSummary, MovedFile};
use super::plan::refuse;
use crate::Problem;
use crate::answer::{Conflict, Mode, Reason};
use crate::ask::Ask;
use crate::commit::check_is_clean;
use crate::recipe::{modules_after, modules_of};
use crate::replace::{Changes, NewFile, NewText, make_all};
use crate::sources::is_module_statement;
use arriving::{Arriving, Target};
use code::Code;
use edits::Edits;
use links::{Way, line_end_of, links_of};
use loading::{Edge, Sides};
use names::Names;
use plan::Plan;
pub(super) use plan::split;
use source::Leaving;
use users::{Exported, Users, exported_by, read_source};

/// A file with a new text.
struct Changed<'a> {
    path: String,
    before: &'a str,
    edits: Edits,
    /// Where something changed, what stood there, and what stands there now.
    changes: Vec<(usize, String, String)>,
}

pub(super) fn move_symbols(
    db: &Connection,
    request: &MoveRequest,
    from: &str,
    symbols: &[&str],
) -> Result<MoveAnswer, Problem> {
    let MoveRequest { config, to, keeps_export, .. } = *request;
    let _moment = db.is_autocommit().then(|| db.unchecked_transaction()).transpose()?;
    let ask = Ask::new(db);
    let root = paths::canonical(&config.root);
    let plan = Plan::of(&ask, config, from, symbols, to)?;
    if ask.unfollowed_language(&plan.from) == Some("Python") {
        return python::move_symbols(ask, request, &root, &plan);
    }
    let modules = if plan.is_new {
        let (like, new) = (root.join(&plan.from), root.join(&plan.to));
        modules_after(config, Planned::with_file(&like, &new))
    } else {
        modules_of(config)
    };
    let names = Names { ask: &ask, root: &root, modules: &modules };
    let arena = Allocator::default();

    let old = read(&arena, &root, &plan.from)?;
    let old = Code::of(&plan.from, &old);
    let there = if plan.is_new { None } else { Some(read(&arena, &root, &plan.to)?) };
    let there = there.as_ref().map(|source| Code::of(&plan.to, source));
    let target = there.as_ref().map(|code| Target::of(&arena, code));

    let leaving = Leaving::of(&arena, &old, &plan)?;
    let arriving = Arriving::of(&arena, &names, &plan, &leaving)?;
    let mut left_alone = arriving.doubts.clone();
    let mut changed = Vec::new();
    let mut new_file = None;
    match &target {
        Some(target) => {
            let arrived = arriving.join(&names, &plan, &leaving, target)?;
            let added = arrived.added.into_iter().map(|(at, text)| (at, String::new(), text));
            changed.push(Changed {
                path: plan.to.clone(),
                before: target.code.text(),
                edits: arrived.edits,
                changes: added.collect(),
            });
        }
        None => new_file = Some(arriving.new_file(&names, &plan, &leaving)?),
    }
    let (stays, doubt) =
        staying::stay(&names, &plan, &leaving, &arriving, target.as_ref(), keeps_export)?;
    changed.push(stays);
    left_alone.extend(doubt);

    let users = Users { names: &names, plan: &plan, exported: exported_by(&leaving), keeps_export };
    changed.extend(users.follow_all(&arena, target.as_ref(), &mut left_alone)?);

    for file in &mut changed {
        file.edits.close_gaps(file.before);
    }
    let mut texts: Vec<(&Changed, String)> =
        changed.iter().map(|file| (file, file.edits.text(file.before))).collect();
    if let Some((_, text)) = texts.iter_mut().find(|(file, _)| file.path == plan.from) {
        end_with_one_line(text);
        left_alone.extend(keep_a_module(&arena, &plan.from, text));
    }
    let after = After { arena: &arena, names: &names, plan: &plan, exported: &users.exported };
    let (mut added, mut removed) = (Vec::new(), Vec::new());
    for (file, text) in &texts {
        after.compare(&file.path, file.before, text, &mut added, &mut removed)?;
    }
    if let Some(text) = &new_file {
        after.compare(&plan.to, "", text, &mut added, &mut removed)?;
    }
    let sides = Sides { names: &names, plan: &plan, leaving: &leaving, target: target.as_ref() };
    left_alone.extend(loading::check(&ask, &plan, &sides, &added, &removed)?);
    left_alone.extend(computed(&leaving, &plan));
    if !keeps_export && !users.exported.is_empty() {
        left_alone.extend(published(&ask, &plan, &users.list()));
    }
    left_alone.extend(mentions::find(config, &root, &plan, &left_alone)?);

    let names = leaving.symbols.iter().map(|symbol| old.name(*symbol));
    let done = Done { texts: &texts, new_file, left_alone };
    done.write(ask, request, &root, &plan, names)
}

/// Everything that a move changes.
struct Done<'c> {
    texts: &'c [(&'c Changed<'c>, String)],
    new_file: Option<String>,
    left_alone: Vec<LeftAlone>,
}

impl Done<'_> {
    /// The answer, and the files if they are to be written.
    fn write<'n>(
        self,
        ask: Ask,
        request: &MoveRequest,
        root: &Path,
        plan: &Plan,
        names: impl Iterator<Item = &'n str>,
    ) -> Result<MoveAnswer, Problem> {
        let Self { texts, new_file, mut left_alone } = self;
        let MoveRequest { config, mode, commits, .. } = *request;
        left_alone.sort_unstable();
        left_alone.dedup();
        let conflicts = conflicts_of(&ask, texts);
        ask.finish()?;
        let moved = names.map(|name| MovedFile {
            from: plan.from.clone(),
            to: plan.to.clone(),
            symbol: Some(name.to_owned()),
        });
        let answer = answer_of(mode, moved.collect(), changed_names(texts), left_alone, conflicts);
        if !answer.conflicts.is_empty() {
            return Ok(answer);
        }
        if commits {
            let mut paths: Vec<&str> = texts.iter().map(|(file, _)| &*file.path).collect();
            paths.extend(plan.is_new.then_some(&*plan.to));
            check_is_clean(&config.root, &paths, &FxHashSet::default(), mode)?;
        }
        if mode == Mode::DryRun {
            return Ok(answer);
        }
        write(root, texts, new_file.map(|text| (&*plan.to, text)), answer)
    }
}

fn changed_names(texts: &[(&Changed, String)]) -> Vec<ChangedName> {
    let in_file = |(file, text): &(&Changed, String)| -> Vec<ChangedName> {
        let changes = file.changes.iter().map(|(at, before, after)| ChangedName {
            file_path: file.path.clone(),
            line_start: line_at(text, file.edits.new_place(*at)),
            before: before.clone(),
            after: after.clone(),
        });
        changes.collect()
    };
    let mut all: Vec<ChangedName> = texts.iter().flat_map(in_file).collect();
    all.sort_unstable();
    all
}

fn answer_of(
    mode: Mode,
    moved: Vec<MovedFile>,
    changed: Vec<ChangedName>,
    left_alone: Vec<LeftAlone>,
    conflicts: Vec<Conflict>,
) -> MoveAnswer {
    let files: FxHashSet<&str> = changed.iter().map(|it| &*it.file_path).collect();
    let summary = MoveSummary {
        files_moved: 0,
        symbols_moved: moved.len(),
        files_changed: files.len(),
        names_changed: changed.len(),
        left_alone: left_alone.len(),
        conflicts: conflicts.len(),
    };
    MoveAnswer { mode, applied: false, moved, changed, left_alone, conflicts, summary }
}

fn write(
    root: &Path,
    texts: &[(&Changed, String)],
    new_file: Option<(&str, String)>,
    mut answer: MoveAnswer,
) -> Result<MoveAnswer, Problem> {
    let changes = Changes {
        texts: texts
            .iter()
            .map(|(file, after)| NewText {
                name: &file.path,
                path: root.join(&file.path),
                before: file.before,
                after: after.clone(),
            })
            .collect(),
        files: new_file
            .into_iter()
            .map(|(name, text)| NewFile { name, path: root.join(name), text })
            .collect(),
        ..Changes::default()
    };
    let late = make_all(&changes)
        .map_err(|problem| problem.of_command("codemap apply", "codemap move"))?;
    answer.conflicts = late.iter().map(|late| conflict(late.name, late.reason)).collect();
    answer.summary.conflicts = answer.conflicts.len();
    answer.applied = answer.conflicts.is_empty();
    Ok(answer)
}

fn read<'a>(arena: &'a Allocator, root: &Path, path: &str) -> Result<Source<'a>, Problem> {
    let bytes = match std::fs::read(root.join(path)) {
        Ok(bytes) => bytes,
        Err(error) => return refuse(format!("{path} can't be read: {error}.")),
    };
    let Ok(text) = String::from_utf8(bytes) else { return refuse(format!("{path} isn't UTF-8.")) };
    match Source::read(arena, path, arena.alloc_str(&text)) {
        Some(source) if !source.has_errors => Ok(source),
        _ => refuse(format!("{path} has a syntax error.")),
    }
}

/// Without empty lines where the last code was.
fn end_with_one_line(text: &mut String) {
    let end = js::trim_end(text).len();
    if text[end..].matches('\n').count() > 1 {
        let line_end = line_end_of(text);
        text.truncate(end);
        text.push_str(line_end);
    }
}

/// A file that neither imports nor exports anything would share its names with
/// all others.
fn keep_a_module(arena: &Allocator, path: &str, text: &mut String) -> Option<LeftAlone> {
    let source = Source::read(arena, path, arena.alloc_str(text))?;
    if source.program.body.iter().any(is_module_statement) {
        return None;
    }
    let is_empty = source.program.body.is_empty();
    let end = line_end_of(text);
    let gap = if is_empty { "" } else { end };
    *text = format!("{text}{gap}export {{}};{end}");
    is_empty.then(|| LeftAlone {
        file_path: path.to_owned(),
        line_start: 1,
        text: path.to_owned(),
        reason: "nothing is left in this file".to_owned(),
    })
}

/// The files as they will be.
struct After<'n> {
    arena: &'n Allocator,
    names: &'n Names<'n>,
    plan: &'n Plan,
    exported: &'n [Exported],
}

impl After<'_> {
    /// Which files a changed one loads now, and which it doesn't load any more.
    fn compare(
        &self,
        path: &str,
        before: &str,
        after: &str,
        added: &mut Vec<Edge>,
        removed: &mut Vec<(String, String)>,
    ) -> Result<(), Problem> {
        let arena = Allocator::default();
        let (before, after) = (arena.alloc_str(before), arena.alloc_str(after));
        let read = |text| read_source(&arena, path, text);
        let (Some(before), Some(after)) = (read(before), read(after)) else { return Ok(()) };
        if after.has_errors && !before.has_errors {
            let is_tsx = |path: &str| split_ending(path).1 == ".tsx";
            return refuse(if path == self.plan.to && is_tsx(path) && !is_tsx(&self.plan.from) {
                format!(
                    "{path} would have a syntax error: in a .tsx file, <T> starts a tag. Write <T,> for a function and x as T for a cast first."
                )
            } else {
                format!("{path} would have a syntax error.")
            });
        }
        let old = self.loaded(&Code::of(path, &before));
        let code = Code::of(path, &after);
        let new = self.loaded(&code);
        removed.extend(old.difference(&new).map(|gone| (path.to_owned(), gone.clone())));
        for target in new.difference(&old) {
            added.push(Edge {
                from: path.to_owned(),
                to: target.clone(),
                needed_at: self.need(&code, target),
            });
        }
        Ok(())
    }

    /// The compiler leaves out imports that are only for types.
    fn loaded(&self, code: &Code) -> BTreeSet<String> {
        let is_known_type =
            |name: &str| self.exported.iter().any(|it| it.is_type && it.name == name);
        let is_used = |name: &links::Name| match name.symbol {
            Some(symbol) => code.uses.iter().any(|it| it.symbol == Some(symbol) && !it.is_type),
            None => !name.is_type && !is_known_type(&name.own),
        };
        let links = links_of(self.arena, code);
        let loads = links.iter().filter(|link| {
            !link.is_type
                && (link.names.is_empty() || link.is_star || link.names.iter().any(is_used))
        });
        loads.filter_map(|link| self.names.led_by(code.path, link)).collect()
    }

    fn need(&self, code: &Code, target: &str) -> Option<String> {
        let links = links_of(self.arena, code);
        let links = links.iter().filter(|link| link.way == Way::Import);
        let links =
            links.filter(|link| self.names.led_by(code.path, link).as_deref() == Some(target));
        let symbols: Vec<_> =
            links.flat_map(|link| link.names.iter().map(|name| name.symbol)).collect();
        let needed = code.needed_while_loading(|_| true);
        let first = needed.iter().find(|it| it.symbol.is_some() && symbols.contains(&it.symbol));
        first.map(|it| format!("{}:{}", code.path, code.line(it.span.start)))
    }
}

/// Values that are computed while a file loads, which is at another moment now.
fn computed(leaving: &Leaving, plan: &Plan) -> Vec<LeftAlone> {
    let code = leaving.code;
    let found = leaving.moved.iter().filter_map(|at| code.computes(*at));
    found
        .map(|text| LeftAlone {
            file_path: plan.to.clone(),
            line_start: 1,
            text: text.to_owned(),
            reason: format!("it runs when this file loads now, not {}", plan.from),
        })
        .collect()
}

/// Nobody here sees who imports a name from a published package.
fn published(ask: &Ask, plan: &Plan, names: &str) -> Vec<LeftAlone> {
    let from = &plan.from;
    ask.list(
        "SELECT DISTINCT declared_in, package_name || ltrim(subpath, '.') FROM package_entries
         WHERE file_path = ? AND kind = 'export' AND is_private = 0
           AND package_name <> '' AND subpath IS NOT NULL",
        [from],
        |row| {
            Ok(LeftAlone {
                file_path: row.get(0)?,
                line_start: 1,
                text: row.get(1)?,
                reason: format!(
                    "{from} is an entry of this package, so others may import {names} from it. --keep-export keeps that working"
                ),
            })
        },
    )
}

fn conflicts_of(ask: &Ask, texts: &[(&Changed, String)]) -> Vec<Conflict> {
    let is_as_known = |file: &Changed| {
        let known = ask.texts("SELECT content_hash FROM files WHERE path = ?", [&file.path]);
        known.first().is_none_or(|known| *known == hash(file.before))
    };
    let changed = texts.iter().filter(|(file, _)| !is_as_known(file));
    changed.map(|(file, _)| conflict(&file.path, Reason::FileChanged)).collect()
}

fn conflict(path: &str, reason: Reason) -> Conflict {
    Conflict {
        file_path: path.to_owned(),
        line_start: 1,
        before_pattern: String::new(),
        actual_at_line: String::new(),
        reason,
        signal_id: None,
    }
}

fn line_at(text: &str, at: usize) -> u32 {
    count(text[..at.min(text.len())].matches('\n').count()) + 1
}
