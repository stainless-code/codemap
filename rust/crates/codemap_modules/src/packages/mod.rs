//! What each `package.json` and `deno.json` offers and asks for, and where the packages it asks
//! for are named: in scripts, in configs, in stylesheets.

mod commands;
mod config_files;
mod entries;
mod facts;
mod lockfile;
mod mentions;

use std::path::Path;

use codemap_text::DENO_CONFIGS;
use indexmap::{IndexMap, IndexSet};
use rusqlite::{Connection, params};
use serde_json::Value;

use crate::deno;
use crate::json::{self, Object};
use crate::manifest::DEPENDENCY_FIELDS;
use crate::paths::name_of;
use crate::workspaces::pnpm_patterns;
pub(crate) use lockfile::LOCKFILES;

use facts::PackageFacts;
pub use mentions::imported_name;
use mentions::{Mention, SoughtNames};

/// A `package.json` or a `deno.json` that is an object. Any other says nothing.
pub(crate) struct ManifestFile {
    pub(crate) path: String,
    pub(crate) text: String,
    pub(crate) fields: Object,
}

type Manifests = IndexMap<String, ManifestFile>;

impl ManifestFile {
    fn read(root: &Path, path: &str) -> Option<Self> {
        let text = read_text(&root.join(path))?;
        let fields = if name_of(path) == "package.json" {
            json::parse_object(&text)?
        } else {
            deno::fields_of(root, path)?
        };
        Some(Self { path: path.to_owned(), fields, text })
    }

    fn name(&self) -> Option<&str> {
        self.fields.get("name")?.as_str()
    }

    fn is_marked_private(&self) -> bool {
        self.fields.get("private") == Some(&Value::Bool(true))
    }
}

fn read_text(path: &Path) -> Option<String> {
    let bytes = codemap_disk::read(path).ok()?;
    Some(
        String::from_utf8(bytes)
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()),
    )
}

/// Fills `package_mentions` for files whose rows are new. None of them is a
/// manifest.
pub(crate) fn write_mentions_of(
    db: &Connection,
    root: &Path,
    files: &[String],
) -> rusqlite::Result<()> {
    let mut find = db.prepare_cached("SELECT 1 FROM files WHERE path = ?")?;
    let mut configs = Vec::new();
    for path in files {
        let mut found = Ok(false);
        let is_config = config_files::is_config_file(path, |path| {
            found = find.exists([path]);
            matches!(found, Ok(true))
        });
        found?;
        if is_config {
            configs.push(path);
        }
    }
    if configs.is_empty() {
        return Ok(());
    }
    let sought = declared_names(db)?;
    write_mentions(db, root, configs.into_iter(), &Manifests::default(), &sought)
}

/// What [`write_declared`] has found, from its rows.
fn declared_names(db: &Connection) -> rusqlite::Result<SoughtNames> {
    let mut sought = SoughtNames::default();
    let mut declared =
        db.prepare("SELECT package, imported_as, short_name, commands FROM declared_packages")?;
    let mut rows = declared.query([])?;
    while let Some(row) = rows.next()? {
        let text = |column| row.get_ref(column)?.as_str().map_err(rusqlite::Error::from);
        let short_name: Option<String> = row.get(2)?;
        let commands: Option<String> = row.get(3)?;
        let commands: Option<Vec<String>> =
            commands.map(|list| serde_json::from_str(&list).unwrap_or_default());
        sought.add(text(0)?, text(1)?, short_name.as_deref(), commands.as_deref());
    }
    Ok(sought)
}

fn indexed_files(db: &Connection) -> rusqlite::Result<IndexSet<String>> {
    db.prepare("SELECT path FROM files")?.query_map([], |row| row.get(0))?.collect()
}

/// Fills `package_entries`, `declared_packages` and `package_mentions`.
pub(crate) fn write_packages(db: &Connection, root: &Path) -> rusqlite::Result<()> {
    let files = indexed_files(db)?;
    let manifests: Manifests = files
        .iter()
        .filter(|path| is_manifest(path) && !is_beside_another_config(path, &files))
        .filter_map(|path| Some((path.clone(), ManifestFile::read(root, path)?)))
        .collect();
    let is_workspace = is_private_workspace(root, &manifests);
    for manifest in manifests.values() {
        entries::write_entries(db, manifest, &files, is_workspace)?;
    }
    let sought = write_declared(db, root, &manifests)?;
    let is_indexed = |path: &str| files.contains(path);
    let configs = files.iter().filter(|path| config_files::is_config_file(path, is_indexed));
    write_mentions(db, root, configs, &manifests, &sought)
}

/// Whether the project itself is no package, but holds some. pnpm has its settings
/// in the same file as its list of packages.
fn is_private_workspace(root: &Path, manifests: &Manifests) -> bool {
    manifests.get("package.json").is_some_and(|manifest| {
        manifest.is_marked_private()
            && (manifest.fields.contains_key("workspaces") || !pnpm_patterns(root).is_empty())
    })
}

fn write_declared(
    db: &Connection,
    root: &Path,
    manifests: &Manifests,
) -> rusqlite::Result<SoughtNames> {
    let mut insert = db.prepare(
        "INSERT INTO declared_packages
           (declared_in, package, kind, version, imported_as, short_name, commands, required_peers)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )?;
    let facts = PackageFacts::new(root, manifests);
    let mut sought = SoughtNames::default();
    for manifest in manifests.values() {
        for kind in DEPENDENCY_FIELDS {
            let declared = manifest.fields.get(kind).and_then(|declared| declared.as_object());
            for (name, version) in declared.into_iter().flatten() {
                let Some(version) = version.as_str() else {
                    continue;
                };
                let imported_as = mentions::imported_name(name);
                let short_name = mentions::short_name(name);
                let (commands, peers) = facts.of(manifest, name);
                insert.execute(params![
                    manifest.path,
                    name,
                    kind,
                    without_url_details(version),
                    imported_as,
                    short_name,
                    commands.as_deref().map(json_list),
                    peers.as_deref().map(json_list),
                ])?;
                sought.add(name, &imported_as, short_name.as_deref(), commands.as_deref());
            }
        }
    }
    Ok(sought)
}

fn write_mentions<'a>(
    db: &Connection,
    root: &Path,
    configs: impl Iterator<Item = &'a String>,
    manifests: &Manifests,
    sought: &SoughtNames,
) -> rusqlite::Result<()> {
    let mut insert = db.prepare(
        "INSERT INTO package_mentions (file_path, package, line_number, word, is_possible)
         VALUES (?, ?, ?, ?, ?)",
    )?;
    for path in configs {
        let names = if is_manifest(path) {
            manifests.get(path).map(|manifest| mentions::names_in_manifest(manifest, sought))
        } else {
            read_text(&root.join(path)).map(|text| mentions::names_in_file(path, &text, sought))
        };
        let Some(names) = names else {
            continue;
        };
        let mut mentions: Vec<_> = sought.mentions(&names).into_iter().collect();
        mentions.sort_unstable_by_key(|(package, _)| *package);
        for (package, Mention { word, line, is_possible }) in mentions {
            insert.execute(params![path, package, line, word, is_possible])?;
        }
    }
    Ok(())
}

/// Deno reads no `deno.jsonc` beside a `deno.json`.
fn is_beside_another_config(path: &str, files: &IndexSet<String>) -> bool {
    path.strip_suffix("deno.jsonc")
        .is_some_and(|folder| files.contains(&format!("{folder}deno.json")))
}

/// Whether the file says what a package offers and asks for.
pub fn is_manifest(path: &str) -> bool {
    let name = name_of(path);
    name == "package.json" || DENO_CONFIGS.contains(&name)
}

fn json_list(texts: &[String]) -> String {
    let mut texts: Vec<&str> = texts.iter().map(String::as_str).collect();
    texts.sort_by(|a, b| json::compare(a, b));
    serde_json::Value::from(texts).to_string()
}

/// `git+https://user:token@host/x#main` becomes `git+https://host`.
fn without_url_details(version: &str) -> String {
    let Some((protocol, rest)) = version.split_once("://") else {
        return version.to_owned();
    };
    let first = rest.split('/').next().unwrap_or_default();
    let host = first.rsplit('@').next().unwrap_or_default();
    let is_host = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let end = host.find(|c| !is_host(c)).unwrap_or(host.len());
    format!("{protocol}://{}", &host[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_version_keeps_no_secrets() {
        for (version, kept) in [
            ("^1.0.0", "^1.0.0"),
            ("git+https://user:to@ken@host.com/x#main", "git+https://host.com"),
            ("https://host:80/a@b", "https://host"),
            ("a://b\nc", "a://b"),
        ] {
            assert_eq!(without_url_details(version), kept);
        }
    }
}
