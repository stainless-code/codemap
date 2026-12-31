//! Everybody who takes the moved symbols from the old file.

use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use codemap_js::{Allocator, Lines, Source, has_script_parts};
use codemap_modules::paths::name_of;
use codemap_modules::{Example, ImportKind, split_ending};
use codemap_text::count;
use rayon::prelude::*;
use regex::Regex;
use rustc_hash::FxHashSet;

use super::super::answer::LeftAlone;
use super::super::mentions::is_code;
use super::super::plan::refuse;
use super::Changed;
use super::arriving::Target;
use super::code::{Code, Member};
use super::edits::{Edits, range};
use super::links::{Link, Open, Style, Taken, Wanted, Way, extend, insert_behind, links_of};
use super::mentions::has_word;
use super::names::{Names, kind_of};
use super::plan::Plan;
use super::source::Leaving;
use crate::Problem;
use crate::ask::Ask;
use crate::module_names::{By, ModuleName, names_in_code, names_in_comments};
use crate::sources::read_text;

/// A name as others import it.
pub(super) struct Exported {
    pub(super) name: String,
    pub(super) is_type: bool,
}

pub(super) struct Users<'n> {
    pub(super) names: &'n Names<'n>,
    pub(super) plan: &'n Plan,
    pub(super) exported: Vec<Exported>,
    pub(super) keeps_export: bool,
}

/// What one of them needs.
struct Followed<'a> {
    changed: Changed<'a>,
    left_alone: Vec<LeftAlone>,
    /// Why it can't follow.
    stuck: Vec<String>,
}

impl<'a> Followed<'a> {
    fn new(path: &str, before: &'a str) -> Self {
        let (path, edits) = (path.to_owned(), Edits::default());
        Self {
            changed: Changed { path, before, edits, changes: Vec::new() },
            left_alone: Vec::new(),
            stuck: Vec::new(),
        }
    }
}

pub(super) fn exported_by(leaving: &Leaving) -> Vec<Exported> {
    let mut all = Vec::new();
    for &symbol in &leaving.symbols {
        let is_type = leaving.code.is_only_a_type(symbol);
        for taken in leaving.exported_as(symbol) {
            if let Taken::Name(name) = taken {
                all.push(Exported { name, is_type });
            }
        }
    }
    all
}

/// Files that import the old one, and those that may name it in a way that the
/// index doesn't know.
fn files_to_read(ask: &Ask, root: &Path, plan: &Plan, names: &[Exported]) -> Vec<String> {
    const WORDS: [&str; 6] = ["ock", "Actual", "require", "import(", "declare module", "@import"];
    let mut files: FxHashSet<String> = ask
        .texts(
            "SELECT file_path FROM imports WHERE resolved_path = ?1
             UNION SELECT file_path FROM exports WHERE re_export_resolved_path = ?1
             UNION SELECT file_path FROM dynamic_imports WHERE resolved_path = ?1",
            [&plan.from],
        )
        .into_iter()
        .collect();
    let stem = split_ending(&plan.from).0;
    let stem = stem.strip_suffix("/index").unwrap_or(stem);
    let stem = name_of(stem);
    let others = ask.texts("SELECT path FROM files", []);
    let may_name_it = |path: &String| {
        is_code(path)
            && !files.contains(path)
            && read_text(root, path).is_some_and(|text| {
                text.contains(stem)
                    && names.iter().any(|it| text.contains(&it.name))
                    && WORDS.iter().any(|word| text.contains(word))
            })
    };
    let others: Vec<String> = others.into_par_iter().filter(may_name_it).collect();
    files.extend(others);
    files.remove(&plan.from);
    files.remove(&plan.to);
    let mut files: Vec<String> = files.into_iter().collect();
    files.sort_unstable();
    files
}

/// The tree of any file with code, also of the scripts in a Vue file.
pub(super) fn read_source<'a>(
    arena: &'a Allocator,
    path: &str,
    text: &'a str,
) -> Option<Source<'a>> {
    if has_script_parts(path) {
        Source::read_script_parts(arena, path, text)
    } else {
        Source::read(arena, path, text)
    }
}

impl Users<'_> {
    fn is_moved(&self, name: &str) -> bool {
        self.exported.iter().any(|it| it.name == name)
    }

    /// The new texts of all of them, or why somebody can't follow.
    pub(super) fn follow_all<'a>(
        &self,
        arena: &'a Allocator,
        target: Option<&Target>,
        left_alone: &mut Vec<LeftAlone>,
    ) -> Result<Vec<Changed<'a>>, Problem> {
        let Names { ask, root, .. } = *self.names;
        let mut stuck = Vec::new();
        let mut changed = Vec::new();
        if let Some(target) = target {
            self.check_target(arena, target, &mut stuck, left_alone);
        }
        self.check_barrels()?;
        for path in files_to_read(ask, root, self.plan, &self.exported) {
            let Ok(bytes) = fs::read(root.join(&path)) else { continue };
            let Ok(text) = String::from_utf8(bytes) else {
                stuck.push(format!("{path} isn't UTF-8"));
                continue;
            };
            let text: &str = arena.alloc_str(&text);
            let Some(source) = read_source(arena, &path, text) else { continue };
            let followed = self.follow(arena, &Code::of(&path, &source), text);
            stuck.extend(followed.stuck);
            left_alone.extend(followed.left_alone);
            if !followed.changed.edits.is_empty() {
                changed.push(followed.changed);
            }
        }
        check_stuck(&stuck, self.keeps_export)?;
        Ok(changed)
    }

    /// `text` is the file itself, and `code` can be only the scripts in it.
    fn follow<'a>(&self, arena: &Allocator, code: &Code, text: &'a str) -> Followed<'a> {
        let path = code.path;
        let mut edits = Edits::default();
        let mut found = Followed::new(path, text);
        let links = links_of(arena, code);
        let leads_to =
            |link: &Link, file: &str| self.names.led_by(path, link).as_deref() == Some(file);
        let old: Vec<&Link> = links.iter().filter(|link| leads_to(link, &self.plan.from)).collect();
        let new: Vec<Open> = links
            .iter()
            .filter(|link| leads_to(link, &self.plan.to))
            .map(|link| Open { link, gone: Vec::new() })
            .collect();
        for link in &old {
            self.follow_link(code, link, &new, &mut edits, &mut found);
        }
        let all = [names_in_code(arena, code.source), names_in_comments(code.source)].concat();
        for name in all {
            let is_in_link =
                links.iter().any(|link| link.place.contains(&(name.text.start as usize)));
            if !is_in_link {
                self.follow_other(code, &name, &mut edits, &mut found);
            }
        }
        found.changed.edits = if has_script_parts(path) {
            edits.moved_to(&code.source.lines, code.text(), &Lines::of(text), text)
        } else {
            edits
        };
        found
    }

    /// The file at the new place can use the old one in the same ways.
    fn check_target(
        &self,
        arena: &Allocator,
        target: &Target,
        stuck: &mut Vec<String>,
        left_alone: &mut Vec<LeftAlone>,
    ) {
        let code = target.code;
        let mut edits = Edits::default();
        let mut found = Followed::new(code.path, code.text());
        for link in &target.links {
            let whole = link.names.iter().find(|name| name.taken == Taken::All);
            if let Some(whole) = whole.filter(|_| link.way == Way::Import)
                && self.names.led_by(code.path, link).as_ref() == Some(&self.plan.from)
            {
                self.check_members(code, link, whole.symbol, &mut found);
            }
        }
        for name in names_in_code(arena, code.source) {
            let is_in_link =
                target.links.iter().any(|link| link.place.contains(&(name.text.start as usize)));
            if !is_in_link {
                self.follow_other(code, &name, &mut edits, &mut found);
            }
        }
        let changes = found.changed.changes.iter();
        stuck.extend(changes.map(|(_, before, _)| format!("{} loads \"{before}\"", code.path)));
        stuck.extend(found.stuck);
        left_alone.extend(found.left_alone);
    }

    fn follow_link(
        &self,
        code: &Code,
        link: &Link,
        new: &[Open],
        edits: &mut Edits,
        found: &mut Followed,
    ) {
        let line = code.line(count(link.place.start));
        let whole = link.names.iter().find(|name| name.taken == Taken::All);
        if let Some(whole) = whole {
            if link.way == Way::Export && !self.keeps_export {
                found.stuck.push(format!(
                    "{}:{line} exports the whole module as {}",
                    code.path, whole.own
                ));
            } else if link.way == Way::Import {
                self.check_members(code, link, whole.symbol, found);
            }
        }
        let gone =
            link.places(|name| matches!(&name.taken, Taken::Name(own) if self.is_moved(own)));
        let is_barrel = link.is_star && whole.is_none();
        let missing = if is_barrel { self.missing_in(code, new) } else { Vec::new() };
        if gone.is_empty() && missing.is_empty() {
            return;
        }
        let example = Example { file: code.path, specifier: &link.module, target: &self.plan.from };
        let module = match self.names.name(Some(example), code.path, &self.plan.to, kind_of(link)) {
            Ok(module) => module,
            Err(_) if self.keeps_export => return,
            Err(reason) => return found.stuck.push(reason),
        };
        if let Some(reason) = self.names.doubt(code.path, &module, &self.plan.to)
            && self.names.doubt(code.path, &link.module, &self.plan.from).is_none()
        {
            found.left_alone.push(LeftAlone {
                file_path: code.path.to_owned(),
                line_start: line,
                text: module.clone(),
                reason,
            });
        }
        let text = code.text();
        let style =
            Style::of(code, std::slice::from_ref(link)).unwrap_or_else(|| Style::of_text(text));
        let module = new.first().map_or(module, |there| there.link.module.clone());
        if is_barrel {
            let wanted: Vec<Wanted> = missing
                .iter()
                .map(|it| Wanted {
                    way: Way::Export,
                    taken: Taken::Name(it.name.clone()),
                    own: it.name.clone(),
                    is_type: it.is_type || link.is_type,
                    is_marked: false,
                    module: module.clone(),
                    attributes: String::new(),
                    note: String::new(),
                })
                .collect();
            let place = link.place.start;
            let added = style.on_one_line().statements(&wanted).into_iter();
            found.changed.changes.extend(added.map(|text| (place, String::new(), text)));
            let left = extend(new, wanted, text, edits);
            if !left.is_empty() {
                insert_behind(link, &style.statements(&left), text, edits);
            }
            return;
        }
        let all = |module: &str| -> Vec<Wanted> {
            gone.iter().map(|at| link.wanted(&link.names[*at], module)).collect()
        };
        let wanted = all(&module);
        let in_answer = style.on_one_line();
        let after = in_answer.statements(&wanted).join(" ");
        let before = in_answer.statements(&all(&link.module)).join(" ");
        found.changed.changes.push((link.place.start, before, after));
        let is_whole = gone.len() == link.names.len();
        if is_whole && !new.iter().any(|open| wanted.iter().any(|one| open.takes(one))) {
            return link.rename_module(&module, text, edits);
        }
        let left = extend(new, wanted, text, edits);
        link.remove(&gone, text, edits);
        if !left.is_empty() {
            insert_behind(link, &style.statements(&left), text, edits);
        }
    }

    /// What a file with `export * from "./a"` doesn't export any more.
    fn missing_in(&self, code: &Code, new: &[Open]) -> Vec<&Exported> {
        let has_star = new.iter().any(|open| open.link.is_star && open.link.names.is_empty());
        if self.keeps_export || has_star {
            return Vec::new();
        }
        self.exported.iter().filter(|it| !self.exports_itself(code.path, &it.name)).collect()
    }

    fn exports_itself(&self, file: &str, name: &str) -> bool {
        let sql = "SELECT 1 FROM exports WHERE file_path = ? AND name = ?";
        self.names.ask.has(sql, [file, name])
    }

    /// A file that hands on everything of two modules leaves out what both have, and
    /// a name of its own hides theirs.
    fn check_barrels(&self) -> Result<(), Problem> {
        let Names { ask, .. } = *self.names;
        let (old, new) = (&self.plan.from, &self.plan.to);
        for it in &self.exported {
            let name = &it.name;
            let others: Vec<(String, String, bool)> = ask.list(
                "SELECT DISTINCT o.file_path, o.re_export_resolved_path, EXISTS (
                   SELECT 1 FROM exports n
                   WHERE n.file_path = o.file_path AND n.name = '*' AND n.re_export_resolved_path = ?1
                 )
                 FROM exports o
                 WHERE o.name = '*' AND o.re_export_resolved_path NOT IN (?1, ?2)
                   AND (o.file_path = ?2 OR o.file_path IN (
                     SELECT file_path FROM exports WHERE name = '*' AND re_export_resolved_path = ?1
                   ))
                   AND EXISTS (
                     SELECT 1 FROM exports e
                     WHERE e.file_path = o.re_export_resolved_path AND e.name = ?3
                     UNION ALL SELECT 1 FROM re_export_chains c
                     WHERE c.from_file = o.re_export_resolved_path AND c.from_name = ?3
                       AND c.to_file <> ?2
                   )
                 ORDER BY 1, 2",
                [new, old, name],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            );
            for (barrel, other, has_both) in others {
                let is_old = barrel == *old;
                if is_old && self.keeps_export || !is_old && self.exports_itself(&barrel, name) {
                    continue;
                }
                let both = if has_both { format!("{new} and {other}") } else { other.clone() };
                return refuse(format!(
                    "{barrel} exports everything of {both}, and {other} has a {name} too."
                ));
            }
        }
        Ok(())
    }

    /// `import * as a from "./a"`: `a.parsePrice` can't follow, and neither can
    /// code that gets the whole object.
    fn check_members(
        &self,
        code: &Code,
        link: &Link,
        symbol: Option<codemap_js::oxc::semantic::SymbolId>,
        found: &mut Followed,
    ) {
        let Some(symbol) = symbol.filter(|_| !self.keeps_export) else { return };
        for Member { name, span } in code.members_of(symbol) {
            let line = code.line(span.start);
            let own = code.name(symbol);
            match name {
                Some(name) if self.is_moved(name) => {
                    found.stuck.push(format!("{}:{line} takes it as {own}.{name}", code.path));
                }
                Some(_) => {}
                None => found.stuck.push(format!(
                    "{}:{line} hands on all of \"{}\" as {own}",
                    code.path, link.module
                )),
            }
        }
    }

    /// `import("./a")`, `require("./a")`, `vi.mock("./a")`, `declare module "./a"`,
    /// and types in comments.
    fn follow_other(&self, code: &Code, it: &ModuleName, edits: &mut Edits, found: &mut Followed) {
        let By::Import(kind) = it.by else { return };
        if self.names.led(code.path, it.name, kind).as_ref() != Some(&self.plan.from) {
            return;
        }
        let text = code.text();
        let place = range(it.text);
        let line = code.line(it.start);
        let is_mentioned = self.exported.iter().any(|own| has_word(text, &own.name));
        if !is_mentioned {
            return;
        }
        let taken = names_taken(text, place.clone());
        let is_all_moved = !taken.is_empty() && taken.iter().all(|name| self.is_moved(name));
        if is_all_moved && !it.is_sum {
            let example = Example { file: code.path, specifier: it.name, target: &self.plan.from };
            match self.names.name(Some(example), code.path, &self.plan.to, kind) {
                Ok(module) => {
                    let change = (place.start, it.name.to_owned(), module.clone());
                    found.changed.changes.push(change);
                    edits.replace(place, module);
                }
                Err(_) if self.keeps_export => {}
                Err(reason) => found.stuck.push(reason),
            }
            return;
        }
        if !taken.is_empty() && !taken.iter().any(|name| self.is_moved(name)) {
            return;
        }
        let call = &text[it.start as usize..];
        let is_loading = kind == ImportKind::Type
            || call.starts_with("import")
            || call.starts_with("require")
            || call.starts_with("declare");
        let is_named = taken.iter().any(|name| self.is_moved(name));
        if is_loading && (is_named || kind != ImportKind::Type) {
            if self.keeps_export {
                return;
            }
            found
                .stuck
                .push(format!("{}:{line} takes the whole module \"{}\"", code.path, it.name));
        } else {
            found.left_alone.push(LeftAlone {
                file_path: code.path.to_owned(),
                line_start: line,
                text: it.name.to_owned(),
                reason: format!(
                    "{} is in {} now, and this names {}",
                    self.list(),
                    self.plan.to,
                    self.plan.from
                ),
            });
        }
    }

    pub(super) fn list(&self) -> String {
        let names: Vec<&str> = self.exported.iter().map(|it| &*it.name).collect();
        names.join(", ")
    }
}

fn check_stuck(stuck: &[String], keeps_export: bool) -> Result<(), Problem> {
    const MOST: usize = 3;
    if stuck.is_empty() {
        return Ok(());
    }
    let mut places: Vec<String> = stuck.iter().take(MOST).cloned().collect();
    let more = stuck.len().saturating_sub(MOST);
    places.extend((more > 0).then(|| format!("And {more} more")));
    let text = places.join(". ");
    let help = if keeps_export {
        ""
    } else {
        " With --keep-export, the old file still exports it, and these places stay as they are."
    };
    refuse(format!("not everybody can follow. {text}.{help}"))
}

/// The names that code takes from a module right where it loads it. Nothing if
/// it may take any.
fn names_taken(text: &str, place: std::ops::Range<usize>) -> Vec<String> {
    static MEMBER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"^["'`]\s*\)\s*\)?\s*\.\s*([\p{ID_Start}$_][\p{ID_Continue}$]*)"#)
            .expect("a valid pattern")
    });
    static TAKEN_APART: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"\{([^{}]*)\}\s*=\s*(?:await\s+import|require)\s*\(\s*["'`]$"#)
            .expect("a valid pattern")
    });
    static IN_COMMENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"@import\s*\{([^{}]*)\}\s*from\s*["'`]$"#).expect("a valid pattern")
    });
    if let Some(member) = MEMBER.captures(&text[place.end..])
        && &member[1] != "then"
    {
        return vec![member[1].to_owned()];
    }
    let before = &text[..place.start];
    let list = TAKEN_APART.captures(before).or_else(|| IN_COMMENT.captures(before));
    let Some(list) = list else { return Vec::new() };
    let names = list[1].split(',').map(|name| {
        let name = name.split([':', '=']).next().unwrap_or(name);
        name.split_whitespace().next().unwrap_or_default().to_owned()
    });
    names.filter(|name| !name.is_empty()).collect()
}
