//! The folders of a workspace, as `package.json` and `pnpm-workspace.yaml` list them.

use std::path::Path;

use codemap_text::js;
use fast_glob::glob_match;
use rustc_hash::FxHashSet;
use serde_json::Value;

use crate::json;
use crate::paths::{folder_of, text};

/// Below `root`, in the order of the patterns.
pub fn workspace_folders(root: &Path) -> Vec<String> {
    let mut folders = Vec::new();
    let mut excluded = FxHashSet::default();
    for pattern in manifest_patterns(root).into_iter().chain(pnpm_patterns(root)) {
        match pattern.strip_prefix('!') {
            Some(pattern) => excluded.extend(expand(root, pattern)),
            None => folders.extend(expand(root, &pattern)),
        }
    }
    let mut seen = FxHashSet::default();
    folders.retain(|folder| !excluded.contains(folder) && seen.insert(folder.clone()));
    folders
}

fn read(path: &Path) -> Option<String> {
    Some(String::from_utf8_lossy(&codemap_disk::read(path).ok()?).into_owned())
}

fn manifest_patterns(root: &Path) -> Vec<String> {
    let manifest = read(&root.join("package.json")).and_then(|text| json::parse_object(&text));
    let workspaces = manifest.as_ref().and_then(|manifest| manifest.get("workspaces"));
    let patterns = match workspaces {
        Some(Value::Object(workspaces)) => workspaces.get("packages"),
        other => other,
    };
    patterns.and_then(json::text_list).unwrap_or_default()
}

pub(crate) fn pnpm_patterns(root: &Path) -> Vec<String> {
    let Some(text) = read(&root.join("pnpm-workspace.yaml")) else {
        return Vec::new();
    };
    let lines: Vec<_> = text.split('\n').map(without_comment).collect();
    let mut patterns = Vec::new();
    let mut is_in_packages = false;
    for (at, line) in lines.iter().enumerate() {
        let value = line.strip_prefix("packages:").map(js::trim);
        if let Some(first) = value.and_then(|value| value.strip_prefix('[')) {
            patterns.extend(items_in_brackets(&[&[first], &lines[at + 1..]].concat().join("\n")));
        } else if value.is_some_and(str::is_empty) {
            is_in_packages = true;
        } else if is_in_packages {
            if let Some(pattern) = list_item(line) {
                patterns.push(pattern.to_owned());
            } else if line.chars().next().is_some_and(|first| !js::is_space(first)) {
                is_in_packages = false;
            }
        }
    }
    patterns
}

fn without_comment(line: &str) -> &str {
    let mut quote = None;
    for (at, c) in line.char_indices() {
        match (quote, c) {
            (Some(open), _) if open == c => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            (None, '#') => return &line[..at],
            _ => {}
        }
    }
    line
}

/// Up to the `]`: `"a", b ]`.
fn items_in_brackets(text: &str) -> Vec<String> {
    let mut items = Vec::new();
    let mut item = String::new();
    let mut quote = None;
    for c in text.chars() {
        match (quote, c) {
            (Some(open), _) if open == c => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            (None, ',' | ']') => {
                items.push(js::trim(&item).to_owned());
                item.clear();
                if c == ']' {
                    break;
                }
            }
            _ => item.push(c),
        }
    }
    items.retain(|item| !item.is_empty());
    items
}

/// The text of `- "text"`, if no quote is left inside.
fn list_item(line: &str) -> Option<&str> {
    let is_quote = |c| matches!(c, '"' | '\'');
    let item = line[js::spaces(line)..].strip_prefix('-')?;
    // Nothing but a space is the workspace itself.
    if !item.is_empty() && js::trim(item).is_empty() {
        return Some("");
    }
    let item = js::trim(item);
    let item = item.strip_prefix(is_quote).unwrap_or(item);
    let item = item.strip_suffix(is_quote).unwrap_or(item);
    (!item.is_empty() && !item.contains(is_quote)).then(|| js::trim(item))
}

fn expand(root: &Path, pattern: &str) -> Vec<String> {
    let pattern = pattern.strip_prefix("./").unwrap_or(pattern).trim_end_matches('/');
    let base = pattern.strip_suffix("/*");
    if base.unwrap_or(pattern).contains(['*', '?', '[', '{']) {
        return find_manifests(root, &format!("{pattern}/package.json"));
    }
    let Some(base) = base else {
        return if codemap_disk::exists(&root.join(pattern)) {
            vec![pattern.to_owned()]
        } else {
            Vec::new()
        };
    };
    let Ok(entries) = codemap_disk::read_dir(&root.join(base)) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| codemap_disk::is_dir(&entry.path()))
        .map(|entry| format!("{base}/{}", entry.file_name().to_string_lossy()))
        .collect()
}

/// Follows no link, except for the folder in which the pattern starts.
fn find_manifests(root: &Path, pattern: &str) -> Vec<String> {
    let is_plain = |part: &&str| !part.contains(['*', '?', '[', '{', '(', '!', '\\']);
    let start = pattern.split('/').take_while(is_plain).collect::<Vec<_>>().join("/");
    let deepest = if pattern.contains("**") || pattern.contains('{') {
        usize::MAX
    } else {
        pattern.split('/').count()
    };
    let mut found = Vec::new();
    let mut open = vec![start];
    while let Some(folder) = open.pop() {
        let Ok(entries) = codemap_disk::read_dir(&root.join(&folder)) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let path = if folder.is_empty() {
                text(Path::new(&name))
            } else {
                format!("{folder}/{}", name.to_string_lossy())
            };
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                if name != "node_modules" && path.split('/').count() < deepest {
                    open.push(path);
                }
            } else if !kind.is_symlink() && name == "package.json" && glob_match(pattern, &path) {
                found.push(folder_of(&path).to_owned());
            }
        }
    }
    found
}
