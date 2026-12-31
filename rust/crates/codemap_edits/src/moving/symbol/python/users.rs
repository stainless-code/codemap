//! Everybody else who uses the moved code.

use std::collections::BTreeSet;

use codemap_python::{MemberUse, When};
use rayon::prelude::*;

use super::super::edits::Edits;
use super::Code;
use super::leaving::Leaving;
use super::text::{is_alone, line_end_of, remove_names};
use super::ways::Ways;
use crate::rename::module_of_object;
use crate::sources::read_text;

pub(super) struct Users<'a> {
    pub(super) ways: &'a Ways<'a>,
    pub(super) leaving: &'a Leaving<'a>,
    pub(super) to: &'a str,
}

/// What one of them needs.
pub(super) struct User {
    pub(super) code: Code,
    pub(super) edits: Edits,
    pub(super) changes: Vec<(usize, String, String)>,
    /// Why it can't follow.
    pub(super) stuck: Vec<String>,
    /// It imports the new file while it loads.
    pub(super) loads: bool,
    /// It doesn't import the old one any more.
    pub(super) is_done: bool,
}

/// Files with one of the names, and whether they have a syntax error.
pub(super) struct Found {
    pub(super) users: Vec<User>,
    pub(super) broken: Vec<(String, u32)>,
}

impl Users<'_> {
    pub(super) fn follow(&self) -> Found {
        let old = &self.leaving.code.path;
        let paths = self
            .ways
            .ask
            .texts("SELECT path FROM files WHERE language = 'python' ORDER BY path", []);
        let relevant: Vec<String> =
            paths.into_iter().filter(|path| path != old && path != self.to).collect();
        let read = |path: String| -> Option<Result<Code, (String, u32)>> {
            let text = read_text(self.ways.root, &path)?;
            let name = self.leaving.names.iter().find(|name| text.contains(&***name));
            // A package can hand a name on without writing it.
            if name.is_none() && !text.contains("import *") {
                return None;
            }
            let has_name = |line: &str| name.is_some_and(|name| line.contains(&**name));
            let line = text.split('\n').position(has_name).unwrap_or(0);
            let broken = (path.clone(), codemap_text::count(line) + 1);
            Some(Code::of(&path, text).ok_or(broken))
        };
        let read: Vec<_> = relevant.into_par_iter().filter_map(read).collect();
        let mut found = Found { users: Vec::new(), broken: Vec::new() };
        for code in read {
            match code {
                Ok(code) => found.users.push(self.look_at(code)),
                Err(broken) => found.broken.push(broken),
            }
        }
        self.check_stars(&mut found.users);
        found
    }

    fn look_at(&self, code: Code) -> User {
        let old = &*self.leaving.code.path;
        let mut edits = Edits::default();
        let (mut changes, mut stuck) = (Vec::new(), Vec::new());
        let (mut loads, mut is_left) = (false, false);
        for import in &code.layout.imports {
            let Some(place) = &import.module else {
                let is_it = |name: &codemap_python::NamePlace| {
                    self.ways.leads(&code.path, code.at(&name.name), old)
                };
                is_left |= import.names.iter().any(is_it);
                continue;
            };
            let module = code.at(place);
            if !self.ways.leads(&code.path, module, old) {
                is_left |= import.names.iter().any(|name| {
                    let whole = join(module, code.at(&name.name));
                    self.ways.leads(&code.path, &whole, old)
                });
                continue;
            }
            let gone: Vec<usize> = (0..import.names.len())
                .filter(|at| self.leaving.has(code.at(&import.names[*at].name)))
                .collect();
            is_left |= gone.len() < import.names.len();
            if gone.is_empty() {
                continue;
            }
            let Some(new) = self.ways.to(&code.path, self.to, module.starts_with('.')) else {
                stuck.push(format!(
                    "no name leads from {} to {}",
                    code.place(import.place.start),
                    self.to
                ));
                continue;
            };
            let names: Vec<String> =
                gone.iter().map(|at| code.at(&import.names[*at].whole()).to_owned()).collect();
            let line = |module: &str| format!("from {module} import {}", names.join(", "));
            if gone.len() == import.names.len() {
                edits.replace(place.clone(), new.clone());
            } else if is_alone(&code.text, &import.place) {
                remove_names(import, &gone, &mut edits);
                let end = code.text[import.place.end..].find('\n');
                let end = end.map_or(code.text.len(), |at| import.place.end + at);
                let end = code.text[..end].trim_end_matches('\r').len();
                let start = super::super::pieces::line_start(&code.text, import.place.start);
                let indent = &code.text[start..import.place.start];
                edits.insert(end, format!("{}{indent}{}", line_end_of(&code.text), line(&new)));
            } else {
                stuck.push(format!(
                    "{} has more than the import on its line",
                    code.place(import.place.start)
                ));
                continue;
            }
            changes.push((import.place.start, line(module), line(&new)));
            loads |= code
                .places
                .imports
                .iter()
                .any(|it| import.place.contains(&it.name.start) && it.when == When::Loading);
        }
        for member in &code.places.members {
            if self.leaving.has(code.at(&member.place)) {
                let module = module_of_object(&code.text, &code.places, member, &|module| {
                    self.ways.leads(&code.path, module, old).then(|| old.to_owned())
                });
                if module.is_some() {
                    stuck.push(taken_as_member(&code, member));
                }
            }
        }
        User { code, edits, changes, stuck, loads, is_done: !is_left }
    }

    /// `from old import *` doesn't bring the names any more.
    fn check_stars(&self, users: &mut [User]) {
        let old = &*self.leaving.code.path;
        let mut holders: BTreeSet<String> = BTreeSet::from([old.to_owned()]);
        let mut open = vec![old.to_owned()];
        while let Some(holder) = open.pop() {
            for user in users.iter_mut() {
                let code = &user.code;
                let star = code.places.imports.iter().find(|import| {
                    code.at(&import.name) == "*"
                        && import
                            .module
                            .as_ref()
                            .is_some_and(|module| self.ways.leads(&code.path, module, &holder))
                });
                let Some(star) = star else { continue };
                let uses = code.places.names.iter().find(|it| {
                    let is_free = it.scope.is_none()
                        || code.is_listed(&it.place)
                            && code.binders(code.at(&it.place)).next().is_none();
                    is_free && self.leaving.has(code.at(&it.place))
                });
                if let Some(it) = uses {
                    user.stuck.push(format!(
                        "{} uses {}, which comes with `import *` on line {}",
                        code.place(it.place.start),
                        code.at(&it.place),
                        code.line(star.name.start)
                    ));
                }
                if holders.insert(code.path.clone()) {
                    open.push(code.path.clone());
                }
            }
        }
        holders.remove(old);
        // Whoever takes the name from a file that only hands it on.
        for user in users.iter_mut() {
            let code = &user.code;
            for import in &code.places.imports {
                let Some(module) = &import.module else { continue };
                if self.leaving.has(code.at(&import.name))
                    && holders.iter().any(|holder| self.ways.leads(&code.path, module, holder))
                {
                    user.stuck.push(format!(
                        "{} imports {} from {module}, which has it from `import *`",
                        code.place(import.name.start),
                        code.at(&import.name)
                    ));
                }
            }
            for member in &code.places.members {
                let find = |module: &str| {
                    let mut own = holders.iter();
                    own.find(|holder| self.ways.leads(&code.path, module, holder)).cloned()
                };
                if self.leaving.has(code.at(&member.place))
                    && module_of_object(&code.text, &code.places, member, &find).is_some()
                {
                    user.stuck.push(taken_as_member(code, member));
                }
            }
        }
    }
}

/// `app.tools.save`
pub(super) fn taken_as_member(code: &Code, member: &MemberUse) -> String {
    format!(
        "{} takes it as {}.{}",
        code.place(member.place.start),
        code.at(&member.object),
        code.at(&member.place)
    )
}

/// `..a` and `b` are `..a.b`, and `..` and `b` are `..b`.
fn join(package: &str, name: &str) -> String {
    if package.ends_with('.') { format!("{package}{name}") } else { format!("{package}.{name}") }
}
