//! What somebody asked for: which names, from where, to where.

use codemap_modules::split_ending;
use codemap_project::{Config, git, paths};

use super::super::plan::{check_language, refuse};
use crate::Problem;
use crate::ask::Ask;
use crate::target::Root;

/// Both paths are below the real folder of the project.
pub(crate) struct Plan {
    pub(super) from: String,
    pub(super) to: String,
    /// There is no such file yet.
    pub(super) is_new: bool,
    pub(super) symbols: Vec<String>,
}

/// `src/a.ts#one,two`. A file or a folder can have a `#` in its name too.
pub(crate) fn split<'f>(config: &Config, from: &'f str) -> Option<(&'f str, Vec<&'f str>)> {
    if config.root.join(from).exists() {
        return None;
    }
    let is_file = |at: &usize| config.root.join(&from[..*at]).is_file();
    let at = from.match_indices('#').map(|(at, _)| at).find(is_file).or_else(|| from.find('#'))?;
    let names = from[at + 1..].split(',').map(|name| name.strip_prefix('#').unwrap_or(name));
    (at > 0).then(|| (&from[..at], names.collect()))
}

impl Plan {
    pub(super) fn of(
        ask: &Ask,
        config: &Config,
        from: &str,
        symbols: &[&str],
        to: &str,
    ) -> Result<Self, Problem> {
        let real = paths::canonical(&config.root);
        let root = Root { named: &config.root, real: &real };
        let written = |path: &str| paths::in_project(&config.root, path);
        let from = match root.find(&written(from)) {
            Ok(target) => target.path,
            Err((path, reason)) => return refuse(format!("{path}: {}.", reason.text())),
        };
        if symbols.iter().any(|name| name.is_empty()) {
            return refuse(format!("name what to move, such as {from}#name."));
        }
        if let Some((file, _)) = to.rsplit_once('#') {
            return refuse(format!(
                "a symbol keeps its name. Move it to {file}, and give it another name with `codemap rename`."
            ));
        }
        let new = written(to);
        let name = from.rsplit('/').next().unwrap_or(&from);
        let to = if to.ends_with(['/', '\\']) || real.join(&new).is_dir() {
            paths::in_project(&config.root, &format!("{new}/{name}"))
        } else {
            new
        };
        let to = match root.find_new(&to) {
            Ok(to) => to,
            Err((path, reason)) => return refuse(format!("{path}: {}.", reason.text())),
        };
        if from == to {
            return refuse(format!("it is in {from} already."));
        }
        let is_new = std::fs::symlink_metadata(real.join(&to)).is_err();
        for file in [&from, &to] {
            if (file == &from || !is_new) && !ask.has_file(file) {
                return refuse(format!(
                    "{file} isn't in the index, so codemap can't say who uses it."
                ));
            }
        }
        check_language(ask, &from)?;
        check_same_language(&from, &to)?;
        for name in symbols {
            check_no_member(ask, &from, name)?;
        }
        if is_new {
            check_new(ask, &real, &to)?;
        }
        let mut symbols: Vec<String> = symbols.iter().map(|name| (*name).to_owned()).collect();
        symbols.dedup();
        Ok(Self { from, to, is_new, symbols })
    }

    /// The command that moves these names.
    pub(super) fn command(&self, names: &[&str]) -> String {
        format!("codemap move {}#{} {}", self.from, names.join(","), self.to)
    }
}

fn check_no_member(ask: &Ask, file: &str, name: &str) -> Result<(), Problem> {
    let name = name.rsplit(['.', '#']).next().unwrap_or(name);
    let holders = ask.texts(
        "SELECT parent_name FROM symbols s WHERE file_path = ?1 AND name = ?2
           AND kind IN ('method', 'property', 'getter', 'setter') AND parent_name IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM symbols o WHERE o.file_path = ?1 AND o.name = ?2
                           AND o.scope_local_id = 0 AND o.parent_name IS NULL)",
        [file, name],
    );
    holders.first().map_or(Ok(()), |holder| {
        refuse(format!(
            "{name} is a member of {holder} in {file}. Only a whole declaration can move, such as {file}#{holder}."
        ))
    })
}

/// How a file is compiled, as far as its name says it.
#[derive(PartialEq, Eq)]
struct Language {
    is_typescript: bool,
    is_declaration: bool,
    is_common_js: bool,
}

fn language_of(path: &str) -> Option<Language> {
    let ending = split_ending(path).1;
    let is_declaration = ending.starts_with(".d.");
    let last = ending.rsplit('.').next().filter(|last| !last.is_empty())?;
    Some(Language {
        is_typescript: last.contains("ts"),
        is_declaration,
        is_common_js: last.starts_with('c'),
    })
}

fn check_same_language(from: &str, to: &str) -> Result<(), Problem> {
    let is_python = |path: &str| path.rsplit_once('.').is_some_and(|(_, ending)| ending == "py");
    if is_python(from) && is_python(to) {
        return Ok(());
    }
    if is_python(from) || is_python(to) {
        return refuse(format!(
            "{from} and {to} aren't in the same language, so a symbol can't move between them."
        ));
    }
    let (Some(old), Some(new)) = (language_of(from), language_of(to)) else {
        let file = if language_of(from).is_some() { to } else { from };
        return refuse(format!(
            "{file} isn't a TypeScript or JavaScript file. A symbol only moves between two of them."
        ));
    };
    if old == new {
        return Ok(());
    }
    refuse(format!("{from} and {to} are compiled in different ways, so the code can't just move."))
}

/// A new file must not be lost, and must not take the imports of another one.
fn check_new(ask: &Ask, root: &std::path::Path, to: &str) -> Result<(), Problem> {
    if git::ignored(root, &[to]).contains_key(to) {
        return refuse(format!("Git ignores {to}, so the file would be lost there."));
    }
    let mut above = to.match_indices('/').map(|(slash, _)| &to[..slash]);
    if let Some(file) = above.find(|path| root.join(path).exists() && !root.join(path).is_dir()) {
        return refuse(format!("{file} is a file, not a folder."));
    }
    let stem = split_ending(to).0;
    let stands_beside = |path: &String| {
        let own = split_ending(path).0;
        own == stem
            || own.strip_suffix("/index") == Some(stem)
            || stem.strip_suffix("/index") == Some(own)
    };
    let others = ask.texts(
        "SELECT path FROM files WHERE path LIKE ?1 || '%'",
        [stem.strip_suffix("/index").unwrap_or(stem)],
    );
    match others.into_iter().find(stands_beside) {
        Some(other) => {
            refuse(format!("{other} is there, and an import can't tell the two files apart."))
        }
        None => Ok(()),
    }
}
