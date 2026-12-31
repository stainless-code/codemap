use std::rc::Rc;

use codemap_db::unfollowed;
use codemap_project::Config;
use codemap_search::show::where_written;
use indexmap::IndexSet;
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

use super::Kind;
use super::definitions::{Definition, find_definitions};
use crate::Problem;
use crate::member_name::{split_member_name, why_no_member};
use crate::sql::{has_rows, is_false, rows};
use crate::target_kind::PropertyKind;

const FILES_NAMED: usize = 10;

/// What is asked for: a file, a function, a member, or another symbol.
#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "ImpactTarget")]
pub struct Target {
    pub kind: Kind,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_of: Option<String>,
    /// The files that define it, or the file itself.
    pub matched_in: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub property_kind: Option<PropertyKind>,
    #[serde(skip_serializing_if = "is_false")]
    pub is_private: bool,
    /// Files with a private property of this name, which isn't meant.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub also_private_in: Vec<String>,
}

impl Target {
    fn new(kind: Kind, name: &str, matched_in: Vec<String>) -> Self {
        Self {
            kind,
            name: name.to_owned(),
            member_of: None,
            matched_in,
            property_kind: None,
            is_private: false,
            also_private_in: Vec::new(),
        }
    }

    pub(crate) fn package(name: &str) -> Self {
        Self::new(Kind::Package, name, Vec::new())
    }

    /// One that is no symbol of its own.
    pub(crate) fn member(
        kind: PropertyKind,
        holder: &str,
        name: &str,
        matched_in: Vec<String>,
    ) -> Self {
        Self {
            member_of: Some(holder.to_owned()),
            property_kind: Some(kind),
            ..Self::new(Kind::Symbol, name, matched_in)
        }
    }

    /// `Store.#save`
    pub(crate) fn label(&self) -> String {
        let holder = self.member_of.as_ref().map_or_else(String::new, |of| format!("{of}."));
        let mark = if self.is_private { "#" } else { "" };
        format!("{holder}{mark}{}", self.name)
    }
}

pub(super) struct FoundTarget {
    pub(super) target: Target,
    pub(super) namesakes: Vec<Rc<Definition>>,
    pub(super) property: Option<Vec<Rc<Definition>>>,
}

pub(super) fn find_target(
    db: &Connection,
    asked: &str,
    files: Option<&[String]>,
) -> rusqlite::Result<FoundTarget> {
    let mut target = resolve_target(db, asked)?;
    if target.kind == Kind::File {
        return Ok(FoundTarget { target, namesakes: Vec::new(), property: None });
    }
    if let Some(files) = files {
        target.matched_in.retain(|file| files.contains(file));
    }
    let namesakes = find_definitions(db, [&*target.name])?;
    let is_target = picks(&target);
    let asks_private = split_member_name(asked).is_some_and(|member| member.asks_private);
    let meant = namesakes.iter().filter(|one| is_target(one));
    let Some(property) = Property::among(meant, asks_private) else {
        return Ok(FoundTarget { target, namesakes, property: None });
    };
    let covered: FxHashSet<_> = property.definitions.iter().map(|one| &*one.file_path).collect();
    let private_in: IndexSet<_> = property
        .private_namesakes
        .iter()
        .map(|one| one.file_path.clone())
        .filter(|file| !covered.contains(&**file))
        .collect();
    target.matched_in.retain(|file| !private_in.contains(file));
    target.property_kind = Some(property.kind);
    target.is_private = property.is_private;
    target.also_private_in = private_in.into_iter().collect();
    Ok(FoundTarget { target, namesakes, property: Some(property.definitions) })
}

/// Whether `name` is a property in `file`, and no function.
pub(crate) fn is_property(db: &Connection, name: &str, file: &str) -> rusqlite::Result<bool> {
    Ok(find_target(db, name, Some(&[file.to_owned()]))?.property.is_some())
}

/// Whether a definition is one of those that `target` means.
pub(super) fn picks(target: &Target) -> impl Fn(&Definition) -> bool + use<> {
    let files: FxHashSet<String> = target.matched_in.iter().cloned().collect();
    let member_of = target.member_of.clone();
    move |one| {
        files.contains(&one.file_path) && (member_of.is_none() || one.parent_name == member_of)
    }
}

struct Property {
    kind: PropertyKind,
    is_private: bool,
    definitions: Vec<Rc<Definition>>,
    private_namesakes: Vec<Rc<Definition>>,
}

impl Property {
    /// `name` and `#name` are two properties. The one that is asked for goes first.
    fn among<'a>(
        definitions: impl Iterator<Item = &'a Rc<Definition>>,
        asks_private: bool,
    ) -> Option<Self> {
        let (named, others): (Vec<_>, Vec<_>) = definitions
            .filter(|one| one.kind != "param")
            .cloned()
            .partition(|one| one.member_name.is_private == asks_private);
        let is_named = !named.is_empty();
        let (picked, others) = if is_named { (named, others) } else { (others, Vec::new()) };
        Some(Self {
            kind: PropertyKind::of(picked.iter().map(|one| &*one.kind))?,
            is_private: asks_private == is_named,
            definitions: picked,
            private_namesakes: if asks_private { Vec::new() } else { others },
        })
    }
}

/// Which definitions count: those of languages whose names are followed, or the
/// others.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Among {
    Followed,
    Unfollowed,
}

pub(crate) fn resolve_target(db: &Connection, asked: &str) -> rusqlite::Result<Target> {
    resolve_target_among(db, asked, Among::Followed)
}

pub(crate) fn resolve_target_among(
    db: &Connection,
    asked: &str,
    among: Among,
) -> rusqlite::Result<Target> {
    let is_among = match among {
        Among::Followed => format!("NOT IN {}", unfollowed::PATHS),
        Among::Unfollowed => format!("IN {}", unfollowed::PATHS),
    };
    // `#save`: the index has the names of private members without it.
    let asked = asked.strip_prefix('#').unwrap_or(asked);
    let is_file =
        asked.contains(['/', '\\']) || has_rows(db, "SELECT 1 FROM files WHERE path = ?", [asked])?;
    if is_file {
        return Ok(Target::new(Kind::File, asked, vec![asked.to_owned()]));
    }
    let files: Vec<String> = rows(
        db,
        &format!(
            "SELECT DISTINCT file_path FROM symbols
             WHERE name = ? AND file_path {is_among} ORDER BY file_path"
        ),
        [asked],
        |row| row.get(0),
    )?;
    if files.is_empty()
        && let Some(member) = split_member_name(asked)
    {
        let files: Vec<String> = rows(
            db,
            &format!(
                "SELECT DISTINCT file_path FROM symbols
                 WHERE name = ? AND parent_name = ? AND file_path {is_among} ORDER BY file_path"
            ),
            [member.name, member.holder],
            |row| row.get(0),
        )?;
        if !files.is_empty() {
            let target = Target::new(Kind::Symbol, member.name, files);
            return Ok(Target { member_of: Some(member.holder.to_owned()), ..target });
        }
    }
    Ok(Target::new(Kind::Symbol, asked, files))
}

/// The files within `scope` that define the target. Nothing if it is a file.
pub(crate) fn defining_files(
    db: &Connection,
    project: Option<&Config>,
    asked: &str,
    scope: &str,
) -> Result<Option<Vec<String>>, Problem> {
    let target = resolve_target(db, asked)?;
    if target.kind == Kind::File {
        return Ok(None);
    }
    let name = target.label();
    let files = target.matched_in;
    if files.is_empty() {
        return Err(not_defined(db, project, &[&name])?);
    }
    let in_scope: Vec<_> = files.iter().filter(|file| is_in_scope(file, scope)).cloned().collect();
    if !in_scope.is_empty() {
        return Ok(Some(in_scope));
    }
    let end = format!("/{scope}");
    let mut with_name: Vec<_> = files.iter().filter(|file| file.ends_with(&end)).cloned().collect();
    Err(Problem::Refused(match with_name.len() {
        0 => format!(
            "No file \"{scope}\" defines \"{name}\". Use the path of a file that does: {}.",
            list_files(&files)
        ),
        1 => return Ok(with_name.pop().map(|file| vec![file])),
        many => format!(
            "{many} files called \"{scope}\" define \"{name}\". Use the path of the one you mean: {}.",
            list_files(&with_name)
        ),
    }))
}

pub(crate) fn is_in_scope(file: &str, scope: &str) -> bool {
    let is_in_folder = |folder| file.strip_prefix(folder).is_some_and(|rest| rest.starts_with('/'));
    // A script such as `bin/release` has no dot either.
    file == scope
        || looks_like_directory(scope) && is_in_folder(scope.strip_suffix('/').unwrap_or(scope))
}

/// A path whose last part has no dot is taken for a folder.
pub(crate) fn looks_like_directory(path: &str) -> bool {
    path.rsplit('/').next().is_some_and(|name| !name.contains('.'))
}

fn list_files(files: &[String]) -> String {
    let named = files[..files.len().min(FILES_NAMED)].join(", ");
    match files.len().saturating_sub(FILES_NAMED) {
        0 => named,
        more => format!("{named} and {more} more"),
    }
}

/// Without `project`, nobody looks whether a file has the name after all.
pub(crate) fn not_defined(
    db: &Connection,
    project: Option<&Config>,
    names: &[&str],
) -> rusqlite::Result<Problem> {
    let mut reasons = Vec::new();
    let mut others = Vec::new();
    for name in names {
        if let Some(reason) = why_no_member(db, name)? {
            reasons.push(reason);
        } else if let Some(places) =
            project.and_then(|config| where_written(name, config, db, None))
        {
            reasons.push(format!("No indexed file defines \"{name}\", but {places}"));
        } else {
            others.push(format!("\"{name}\""));
        }
    }
    if !others.is_empty() {
        reasons.push(format!("No indexed file defines {}.", others.join(" or ")));
    }
    Ok(Problem::Refused(reasons.join(" ")))
}
