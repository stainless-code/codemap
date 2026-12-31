use std::path::Path;

use codemap_disk::Kind;
use codemap_text::{DENO_CONFIGS, VITE_CONFIGS, js};
use rustc_hash::FxHashSet;
use serde_json::Value;

use super::{MANIFEST, Project, TSCONFIG};
use crate::disk_spelling::DiskSpelling;
use crate::disk_state::hash;
use crate::json::{self, Object, is_truthy};
use crate::manifest::dependency_in;
use crate::paths::{folder_of, name_of};
use crate::suffixes::REACT_NATIVE;

/// What the resolver reads of a manifest. A new field has to be added here.
const FIELDS: [&str; 8] =
    ["name", "main", "module", "types", "typings", "exports", "imports", "workspaces"];

fn names() -> impl Iterator<Item = &'static str> {
    [MANIFEST, TSCONFIG].into_iter().chain(DENO_CONFIGS).chain(VITE_CONFIGS)
}

fn is_manifest(name: &str) -> bool {
    names().any(|manifest| manifest == name)
}

pub(super) struct ProjectManifest {
    pub(super) folder: String,
    pub(super) fields: Object,
}

impl ProjectManifest {
    pub(super) fn has_workspaces(&self) -> bool {
        self.fields.get("workspaces").is_some_and(is_truthy)
    }

    pub(super) fn name(&self) -> Option<&str> {
        self.fields.get("name")?.as_str()
    }
}

/// The hash of what counts, and the fields if there are any.
pub(super) fn read_manifest(path: &Path) -> (Option<String>, Option<Object>) {
    let Ok(bytes) = codemap_disk::read(path) else {
        return (None, None);
    };
    let text = String::from_utf8_lossy(&bytes);
    let fields = match json::parse(&text) {
        Some(Value::Object(fields)) => Some(fields),
        Some(Value::Array(_)) => Some(Object::new()),
        // As a whole: nobody can say which part counts.
        None | Some(Value::Null) => return (Some(hash(&text)), None),
        Some(_) => None,
    };
    let field = |name: &str| fields.as_ref().and_then(|fields| fields.get(name)).cloned();
    let counted = FIELDS.iter().map(|name| field(name).unwrap_or_default());
    // Only where it is so, because every other project has the same hash as in the
    // TypeScript version.
    let has_platforms = fields.as_ref().is_some_and(|fields| {
        REACT_NATIVE.iter().any(|name| dependency_in(fields, name).is_some())
    });
    let counted = counted.chain(has_platforms.then(|| Value::from(REACT_NATIVE[0])));
    (Some(hash(&js::stringify(&counted.collect::<Value>()))), fields)
}

/// All manifests, configs of Deno and tsconfigs, in no particular order.
pub(super) fn find_manifests(
    root: &Path,
    project: &Project,
    git_files: &FxHashSet<String>,
) -> Vec<String> {
    let mut paths = tracked_exceptions(root, project, git_files);
    let mut open = vec![String::new()];
    // In there, only what Git lists counts. `tree.rs` in `codemap_project` has to
    // find the same.
    let mut caches: Vec<String> = Vec::new();
    while let Some(folder) = open.pop() {
        let Ok(entries) = codemap_disk::read_dir(&root.join(&folder)) else {
            continue;
        };
        let entries: Vec<_> = entries.flatten().collect();
        let is_marked = entries.iter().any(|entry| entry.file_name() == "CACHEDIR.TAG");
        if is_marked && !folder.is_empty() && codemap_disk::is_cache(&root.join(&folder)) {
            caches.push(folder + "/");
            continue;
        }
        for entry in entries {
            let (Ok(kind), name) = (entry.file_type(), entry.file_name()) else {
                continue;
            };
            let Some(name) = name.to_str() else {
                continue;
            };
            let path = if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") };
            if kind.is_dir() {
                if name != "node_modules" && !has_part(name, project.exclude_dir_names) {
                    open.push(path);
                }
            } else if !kind.is_symlink()
                && (is_manifest(name)
                    || project.languages.iter().any(|language| (language.is_manifest)(&path)))
            {
                paths.push(path);
            }
        }
    }
    let is_listed = |path: &&String| {
        is_manifest(name_of(path))
            && caches.iter().any(|cache| path.starts_with(cache))
            && !has_part(path, project.exclude_dir_names)
            && !has_part(path, &["node_modules".to_owned()])
            && is_file_without_links(root, path)
    };
    if !caches.is_empty() {
        paths.extend(git_files.iter().filter(is_listed).cloned());
    }
    paths
}

/// Those that Git tracks although a folder such as `build` is left out.
fn tracked_exceptions(
    root: &Path,
    project: &Project,
    git_files: &FxHashSet<String>,
) -> Vec<String> {
    let is_exception = |path: &&String| {
        let lower = path.to_lowercase();
        is_manifest(name_of(&lower))
            && has_part(&lower, project.exclude_dir_names)
            && !has_part(path, project.exclude_tracked_dir_names)
    };
    let mut paths: Vec<String> = git_files.iter().filter(is_exception).cloned().collect();
    if paths.is_empty() {
        return paths;
    }
    if let Some(spelling) = DiskSpelling::of(root) {
        for path in &mut paths {
            *path = spelling.spell(path);
        }
    }
    paths.retain(|path| is_manifest(name_of(path)) && is_file_without_links(root, path));
    paths
}

/// In a folder such as `build`, only files that Git tracks count. Where they lead
/// is also up to a manifest or a tsconfig there that Git doesn't track.
pub(super) fn beside_tracked_files(
    root: &Path,
    project: &Project,
    git_files: &FxHashSet<String>,
) -> Vec<String> {
    let folders: FxHashSet<&str> = git_files.iter().map(|path| folder_of(path)).collect();
    let mut left_out: FxHashSet<&str> = FxHashSet::default();
    #[expect(clippy::iter_over_hash_type, reason = "the result is a set")]
    for mut folder in folders {
        if has_part(folder, project.exclude_tracked_dir_names) {
            continue;
        }
        while has_part(folder, project.exclude_dir_names) && left_out.insert(folder) {
            folder = folder_of(folder);
        }
    }
    let paths =
        left_out.iter().flat_map(|folder| names().map(move |name| format!("{folder}/{name}")));
    paths.filter(|path| is_file_without_links(root, path)).collect()
}

fn is_file_without_links(root: &Path, path: &str) -> bool {
    let ends = path.match_indices('/').map(|(at, _)| at).chain([path.len()]);
    ends.map(|end| codemap_disk::own_kind(&root.join(&path[..end])))
        .all(|kind| kind.is_ok_and(|kind| kind != Kind::Link))
        && codemap_disk::is_file(&root.join(path))
}

/// Whether a folder of the path, or the file itself, has one of the names.
pub(super) fn has_part(path: &str, names: &[String]) -> bool {
    path.split(['/', '\\']).any(|part| names.iter().any(|name| name == part))
}
