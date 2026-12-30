//! Which files a tsconfig includes, with the rules of TypeScript: a folder
//! means everything in it, and in `include` a wildcard finds no name with a
//! leading dot, no package folder and no `.min.js`.

use std::path::{Path, PathBuf};

use rustc_hash::FxHashSet;
use serde_json::Value;

use super::file::{FileLists, Options};
use super::fill;
use crate::paths::{extension, resolve, text};

const PACKAGE_FOLDERS: [&str; 3] = ["node_modules", "bower_components", "jspm_packages"];

pub(super) struct Inclusion {
    /// As paths, because on Windows `/` and `\` are the same in them.
    listed: FxHashSet<PathBuf>,
    included: Vec<Pattern>,
    excluded: Vec<Pattern>,
    reads_javascript: bool,
}

impl Inclusion {
    pub(super) fn new(lists: &FileLists, options: &Options, folder: &Path) -> Self {
        let place = |path: &str| resolve(folder, fill(path, folder));
        let compile = |paths: &[String], role| {
            paths.iter().filter_map(|path| Pattern::of(&text(&place(path)), role)).collect()
        };
        let outputs = || {
            let outputs = [&options.out_dir, &options.declaration_dir].into_iter().flatten();
            outputs.filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>()
        };
        let all = || match lists.files {
            Some(_) => Vec::new(),
            None => vec![text(&folder.join("**/*"))],
        };
        Self {
            listed: lists.files.iter().flatten().map(|path| place(path)).collect(),
            included: compile(&lists.include.clone().unwrap_or_else(all), Role::Include),
            excluded: compile(&lists.exclude.clone().unwrap_or_else(outputs), Role::Exclude),
            reads_javascript: options.reads_javascript(),
        }
    }

    pub(super) fn has(&self, file: &Path) -> bool {
        if self.listed.contains(file) {
            return true;
        }
        let path = text(file);
        if !self.reads_javascript && is_javascript(&path) {
            return false;
        }
        let path = path.replace('\\', "/");
        let parts: Vec<&str> = path.split('/').collect();
        let is_in = |pattern: &Pattern| pattern.matches(&parts);
        self.included.iter().any(is_in) && !self.excluded.iter().any(is_in)
    }
}

fn is_javascript(path: &str) -> bool {
    let end = extension(path).to_ascii_lowercase();
    matches!(end.as_str(), ".js" | ".jsx" | ".cjs" | ".mjs" | ".cjsx" | ".mjsx")
}

#[derive(Clone, Copy, PartialEq)]
enum Role {
    Include,
    Exclude,
}

struct Pattern {
    role: Role,
    parts: Vec<Part>,
}

enum Part {
    /// `**`
    AnyFolders,
    Exactly(String),
    /// UTF-16 units, because `?` stands for one.
    Like(Vec<u16>),
}

impl Pattern {
    fn of(pattern: &str, role: Role) -> Option<Self> {
        let pattern = pattern.replace('\\', "/");
        let mut parts: Vec<&str> =
            pattern.strip_suffix('/').unwrap_or(&pattern).split('/').collect();
        let last = *parts.last()?;
        if role == Role::Include && last == "**" {
            return None;
        }
        if !last.contains(['.', '*', '?']) {
            parts.extend(["**", "*"]);
        }
        let parse = |part: &str| match part {
            "**" => Part::AnyFolders,
            _ if part.contains(['*', '?']) => Part::Like(part.encode_utf16().collect()),
            _ => Part::Exactly(part.to_owned()),
        };
        Some(Self { role, parts: parts.into_iter().map(parse).collect() })
    }

    fn matches(&self, path: &[&str]) -> bool {
        self.matches_from(&self.parts, path)
    }

    fn matches_from(&self, parts: &[Part], path: &[&str]) -> bool {
        let Some((part, rest)) = parts.split_first() else {
            // What excludes a folder excludes all in it.
            return path.is_empty() || self.role == Role::Exclude;
        };
        if matches!(part, Part::AnyFolders) {
            let folders = path.iter().take_while(|name| self.may_be_any(name)).count();
            return (0..=folders).any(|skipped| self.matches_from(rest, &path[skipped..]));
        }
        let Some((name, below)) = path.split_first() else {
            return false;
        };
        let is_match = match part {
            Part::Exactly(wanted) => wanted == name,
            Part::Like(wanted) => self.is_like(wanted, name, below.is_empty()),
            Part::AnyFolders => false,
        };
        is_match && self.matches_from(rest, below)
    }

    fn may_be_any(&self, name: &str) -> bool {
        self.role == Role::Exclude || (!name.starts_with('.') && !PACKAGE_FOLDERS.contains(&name))
    }

    fn is_like(&self, pattern: &[u16], name: &str, is_last: bool) -> bool {
        let name_units: Vec<u16> = name.encode_utf16().collect();
        if self.role == Role::Exclude {
            return matches_units(pattern, &name_units, &|_| true);
        }
        if PACKAGE_FOLDERS.contains(&name) {
            return false;
        }
        let min_js: Vec<u16> = ".min.js".encode_utf16().collect();
        let may_be_in_star = |rest: &[u16]| !(is_last && rest == min_js);
        let is_dot = |unit: Option<&u16>| unit == Some(&u16::from(b'.'));
        match pattern.first() {
            Some(first) if *first == u16::from(b'*') => {
                let rest = &pattern[1..];
                // The first star finds nothing, or a name without a leading dot.
                matches_units(rest, &name_units, &may_be_in_star)
                    || (!is_dot(name_units.first())
                        && matches_units(pattern, &name_units, &may_be_in_star))
            }
            Some(first) if *first == u16::from(b'?') && is_dot(name_units.first()) => false,
            _ => matches_units(pattern, &name_units, &may_be_in_star),
        }
    }
}

/// `may_be_in_star` gets the rest of the name from the unit that a star would take.
fn matches_units(pattern: &[u16], name: &[u16], may_be_in_star: &dyn Fn(&[u16]) -> bool) -> bool {
    match pattern.split_first() {
        None => name.is_empty(),
        Some((unit, rest)) if *unit == u16::from(b'*') => {
            let taken = (0..name.len()).take_while(|at| may_be_in_star(&name[*at..])).count();
            (0..=taken).any(|taken| matches_units(rest, &name[taken..], may_be_in_star))
        }
        Some((unit, rest)) => {
            let is_match = |first: &u16| *unit == u16::from(b'?') || first == unit;
            name.split_first().is_some_and(|(first, name)| {
                is_match(first) && matches_units(rest, name, may_be_in_star)
            })
        }
    }
}
