//! Tests put something else into a module: `patch("app.tools.requests")`,
//! `monkeypatch.setattr(tools, "requests", fake)` and `tools.requests = fake`. The moved
//! code reads the `requests` of its new file, so none of them reaches it any more.

use std::collections::BTreeSet;

use codemap_modules::paths::folder_of;
use codemap_python::MemberUse;
use rayon::prelude::*;

use super::super::super::answer::LeftAlone;
use super::Code;
use super::leaving::{Leaving, Needs};
use super::ways::Ways;
use crate::rename::{Mentions, module_of_object};
use crate::sources::read_text;

pub(super) struct Doubles<'a> {
    pub(super) ways: &'a Ways<'a>,
    pub(super) mentions: Mentions<'a>,
    pub(super) to: &'a str,
    /// What the moved code reads in the old file, and in the new one from now on.
    names: BTreeSet<&'a str>,
    /// Those that the old file doesn't have any more.
    gone: BTreeSet<&'a str>,
}

impl<'a> Doubles<'a> {
    /// `now` is the old file after the move.
    pub(super) fn new(
        ways: &'a Ways,
        mentions: Mentions<'a>,
        leaving: &'a Leaving,
        needs: &'a Needs,
        now: &Code,
    ) -> Self {
        let imports = needs.imports.iter().filter(|it| !it.is_typing && !it.is_for_head);
        let names: BTreeSet<&str> = imports
            .map(super::leaving::Needed::own)
            .chain(needs.helpers.iter().map(String::as_str))
            .collect();
        let gone =
            names.iter().copied().filter(|name| now.binders(name).next().is_none()).collect();
        Self { ways, mentions, to: leaving.to, names, gone }
    }

    pub(super) fn find(&self) -> Vec<LeftAlone> {
        let from = self.from();
        // `tools` for `app/tools.py`, and `app` for `app/__init__.py`.
        let stem = from.strip_suffix(".py").unwrap_or(from);
        let stem = stem.strip_suffix("/__init__").unwrap_or(stem);
        let module = stem.rsplit('/').next().unwrap_or(stem);
        if self.names.is_empty() {
            return Vec::new();
        }
        let paths = self
            .ways
            .ask
            .texts("SELECT path FROM files WHERE language = 'python' ORDER BY path", []);
        let (root, names) = (self.ways.root, &self.names);
        let read = |path: String| {
            let text = read_text(root, &path)?;
            // Beside the package, a file can say `from . import tools`.
            let is_near = folder_of(&path) == folder_of(from);
            let is_asked = text.contains(module) || is_near && text.contains("from .");
            let has_one = is_asked && names.iter().any(|name| text.contains(name));
            has_one.then(|| Code::of(&path, text)).flatten()
        };
        let others: Vec<String> = paths.into_iter().filter(|path| path != from).collect();
        let codes: Vec<Code> = others.into_par_iter().filter_map(read).collect();
        codes.iter().flat_map(|code| self.look_into(code)).collect()
    }

    fn look_into(&self, code: &Code) -> Vec<LeftAlone> {
        let mut found = Vec::new();
        let mut add = |at: usize, name: &str, is_there: bool| {
            let reason = if is_there {
                format!("the moved code reads the {name} of {} now", self.to)
            } else {
                format!("{} has no {name} any more", self.from())
            };
            found.push(LeftAlone {
                file_path: code.path.clone(),
                line_start: code.line(at),
                text: name.to_owned(),
                reason,
            });
        };
        for place in &code.places.texts {
            let text = code.at(place);
            if let Some(name) = self.names.get(text) {
                if self.is_after_module(code, place.start) {
                    add(place.start, name, true);
                }
                continue;
            }
            // `app.tools.requests.get`
            for (dot, _) in text.match_indices(['.', ':']) {
                let name = text[dot + 1..].split(['.', ':']).next().unwrap_or_default();
                if let Some(name) = self.names.get(name)
                    && self.mentions.is_holder(&code.path, &text[..=dot])
                {
                    add(place.start, name, true);
                }
            }
        }
        for member in &code.places.members {
            let Some(name) = self.names.get(code.at(&member.place)) else { continue };
            let rest = code.text[member.place.end..].trim_ascii_start();
            let is_set = rest.starts_with('=') && !rest.starts_with("==");
            let is_gone = self.gone.contains(name);
            if (is_set || is_gone) && self.is_of_old(code, member) {
                add(member.place.start, name, !is_gone);
            }
        }
        found
    }

    /// `tools, "requests"`
    fn is_after_module(&self, code: &Code, start: usize) -> bool {
        let before = code.text[..start].trim_end_matches(['"', '\'']).trim_ascii_end();
        let Some(before) = before.strip_suffix(',').map(str::trim_ascii_end) else { return false };
        let is_part = |c: char| c == '.' || c == '_' || c.is_alphanumeric();
        let object = before.trim_end_matches(is_part).len()..before.len();
        let root = code.places.names.iter().find(|it| it.place.start == object.start);
        root.is_some_and(|root| {
            let member = MemberUse { place: 0..0, object, scope: root.scope, when: root.when };
            self.is_of_old(code, &member)
        })
    }

    fn is_of_old(&self, code: &Code, member: &MemberUse) -> bool {
        let from = self.from();
        let find =
            |module: &str| self.ways.leads(&code.path, module, from).then(|| from.to_owned());
        module_of_object(&code.text, &code.places, member, &find).is_some()
    }

    fn from(&self) -> &str {
        self.mentions.holders.first().map_or("", String::as_str)
    }
}
