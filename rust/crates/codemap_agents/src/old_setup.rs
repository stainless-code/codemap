//! What `codemap agents init` of the versions 0.12 to 0.15 wrote, the same
//! files and texts in each version.

use std::path::{Path, PathBuf};
use std::{env, fs};

use codemap_project::jsonc::{self, Key};
use codemap_project::{Refusal, paths};
use regex::Regex;
use serde_json::{Map, Value, json};

use crate::files::{self, Change};
use crate::parts::{self, Markers};

#[derive(Debug)]
pub struct OldFile {
    /// Below the project
    pub path: &'static str,
    pub state: OldState,
}

#[derive(Debug)]
pub enum OldState {
    Removable(Change),
    /// It stays, and why
    Kept(String),
    /// A person wrote it, with the same name
    NeverOurs(String),
}

const RULE: &str = ".agents/rules/codemap.md";
const RULE_HASH: &str = "7bb0165e8ad46b37978545fcd0ae736f74a48415385d073ba2ab642f7e89c95b";
const RULE_COPIES: [&str; 5] = [
    ".cursor/rules/codemap.mdc",
    ".windsurf/rules/codemap.md",
    ".continue/rules/codemap.md",
    ".clinerules/codemap.md",
    ".amazonq/rules/codemap.md",
];
const SKILL: &str = ".agents/skills/codemap/SKILL.md";
const SKILL_HASH: &str = "b31ec84b384ce914f10f4fa66b6cb4d8b8fc2abea6e1131f73b1280ab8b4642f";
const TEMPLATE_MARKER: &str = "<!-- codemap-init:managed -->";

const SECTION_HASHES: [(&str, &str); 4] = [
    ("CLAUDE.md", "6ab12bfcaa18edb293b36f70a24f53268c55a5131ad60036f3591204748ab754"),
    ("AGENTS.md", "64b7c91412d52d2518232ac68d1475ce9dc519644ed32b8db99dd730ecdb7098"),
    ("GEMINI.md", "2bf44252da914039d4871d806b73dd2737625a379172dde5fe12a8aa06f8fb5f"),
    (
        ".github/copilot-instructions.md",
        "434f12ad96165d8591ed25e83700c244ce309a130c6df670912a3672471230aa",
    ),
];
const SECTION_MARKERS: Markers =
    Markers { begin: "<!-- codemap-pointer:begin -->", end: "<!-- codemap-pointer:end -->" };

/// The files with MCP servers, and the name of their list.
const MCP_MAPS: [(&str, &str); 8] = [
    (MCP_JSON, "mcpServers"),
    (".cursor/mcp.json", "mcpServers"),
    (".vscode/mcp.json", "servers"),
    (".continue/mcpServers/codemap-mcp.json", "mcpServers"),
    (".cline/mcp.json", "mcpServers"),
    (".gemini/settings.json", "mcpServers"),
    (".amazonq/mcp.json", "mcpServers"),
    (".amazonq/default.json", "mcpServers"),
];
const MCP_JSON: &str = ".mcp.json";
const OLD_COMMAND: &str = r"^(?:codemap|(?:npx|bunx|pnpm exec|yarn exec) codemap|(?:npx|bunx|pnpm dlx|yarn dlx) @stainless-code/codemap@(?:latest|[~^]?[0-9]\S*)) mcp --watch(?: --root \$\{workspaceFolder\})?$";

const CLAUDE_SETTINGS: &str = ".claude/settings.json";
const CLAUDE_PERMISSION: &str = "mcp__codemap__*";

const CHANGED: &str = "it was changed since `agents init` wrote it";

pub(crate) fn is_old_template(text: &str) -> bool {
    text.contains(TEMPLATE_MARKER)
}

pub fn find_old_setup(root: &Path) -> Vec<OldFile> {
    let mut old = OldSetup { root, files: Vec::new() };
    old.template(RULE, RULE_HASH);
    for path in RULE_COPIES {
        old.rule_copy(path);
    }
    old.template(SKILL, SKILL_HASH);
    for (path, _) in SECTION_HASHES {
        old.section(path);
    }
    for (path, map) in MCP_MAPS {
        old.mcp_entry(path, map);
    }
    old.claude_permission();
    old.files
}

impl OldFile {
    /// Deletes what `agents init` wrote.
    pub fn remove(root: &Path, change: Change) -> Result<(), Refusal> {
        files::write_all_or_nothing(root, &[change])
    }
}

/// The entry of `agents init` that counts for all projects of the user.
pub fn find_old_user_wide_file() -> Option<PathBuf> {
    let file = env::home_dir()?.join(".codeium/windsurf/mcp_config.json");
    let entry = jsonc::member(&files::read(&file).ok()?, &["mcpServers", "codemap"]).ok()??;
    is_old_entry(&entry).then_some(file)
}

struct OldSetup<'a> {
    root: &'a Path,
    files: Vec<OldFile>,
}

type Found = Result<Option<OldState>, Refusal>;

impl OldSetup<'_> {
    fn visit(&mut self, path: &'static str, look: impl FnOnce(&str, &Path) -> Found) {
        let file = self.root.join(path);
        if paths::leads_out(self.root, &file) || !file.exists() {
            return;
        }
        let state = match files::read(&file).and_then(|text| look(&text, &file)) {
            Ok(None) => return,
            Ok(Some(state)) => state,
            Err(refusal) => {
                let bytes = fs::read(&file).unwrap_or_default();
                if !String::from_utf8_lossy(&bytes).contains("codemap") {
                    return;
                }
                OldState::Kept(refusal.0)
            }
        };
        self.files.push(OldFile { path, state });
    }

    fn find(&self, path: &str) -> Option<&OldState> {
        self.files.iter().find(|old| old.path == path).map(|old| &old.state)
    }

    fn template(&mut self, path: &'static str, hash: &str) {
        self.visit(path, |text, file| {
            Ok(is_old_template(text)
                .then(|| if parts::hash(text) == hash { write(file, None) } else { changed() }))
        });
    }

    fn rule_copy(&mut self, path: &'static str) {
        let file = self.root.join(path);
        let folder = file.parent().expect("it is in a folder");
        if paths::leads_out(self.root, folder) {
            return;
        }
        let Ok(link) = fs::read_link(&file) else { return self.template(path, RULE_HASH) };
        let target = paths::resolve(folder, link);
        if target != paths::resolve(self.root, RULE) {
            return;
        }
        let rule = self.find(RULE);
        let state = if matches!(rule, Some(OldState::Removable(_))) || !target.exists() {
            write(&file, None)
        } else if rule.is_some() {
            OldState::Kept(format!("it links to {RULE}, which stays"))
        } else {
            return;
        };
        self.files.push(OldFile { path, state });
    }

    fn section(&mut self, path: &'static str) {
        let root = paths::canonical(self.root);
        let real = paths::canonical(&self.root.join(path));
        let links_to_another =
            SECTION_HASHES.iter().any(|(other, _)| *other != path && root.join(other) == real);
        if links_to_another {
            return;
        }
        self.visit(path, |text, file| {
            Ok(parts::find_section(text, SECTION_MARKERS).map(|section| {
                let hash = parts::hash(section);
                if !SECTION_HASHES.iter().any(|(_, ours)| *ours == hash) {
                    return changed();
                }
                let rest = parts::cut_section(text, SECTION_MARKERS);
                write(file, (!rest.is_empty()).then_some(rest))
            }))
        });
    }

    fn mcp_entry(&mut self, path: &'static str, map: &'static str) {
        self.visit(path, |text, file| {
            let member = [map, "codemap"];
            let Some(entry) = jsonc::member(text, &member)? else { return Ok(None) };
            if !is_old_entry(&entry) {
                return Ok(Some(why_kept(&entry)));
            }
            let fresh = parts::mcp_file(map, &entry);
            Ok(Some(write(file, cut(text, &member.map(Key::Name), &fresh)?)))
        });
    }

    fn claude_permission(&mut self) {
        if !matches!(self.find(MCP_JSON), Some(OldState::Removable(_))) {
            return;
        }
        self.visit(CLAUDE_SETTINGS, |text, file| {
            let allowed = jsonc::member(text, &["permissions", "allow"])?;
            let place = allowed
                .as_ref()
                .and_then(Value::as_array)
                .and_then(|allowed| allowed.iter().position(|item| item == CLAUDE_PERMISSION));
            let Some(place) = place else { return Ok(None) };
            let path = [Key::Name("permissions"), Key::Name("allow"), Key::Place(place)];
            let fresh = json!({ "permissions": { "allow": [CLAUDE_PERMISSION] } });
            let fresh = format!("{}\n", jsonc::pretty(&fresh, "  "));
            Ok(Some(write(file, cut(text, &path, &fresh)?)))
        });
    }
}

fn write(file: &Path, content: Option<String>) -> OldState {
    OldState::Removable(Change { file: file.to_owned(), content })
}

fn changed() -> OldState {
    OldState::Kept(CHANGED.to_owned())
}

fn why_kept(entry: &Value) -> OldState {
    let args = entry.get("args").and_then(Value::as_array);
    if args.is_some_and(|args| args.iter().any(|arg| arg == "--watch")) {
        return changed();
    }
    OldState::NeverOurs("its codemap entry isn't one that Codemap wrote".to_owned())
}

fn is_old_entry(entry: &Value) -> bool {
    let Some(entry) = entry.as_object() else { return false };
    let has = |name: &str, usual: Value| entry.get(name).is_none_or(|value| *value == usual);
    let known = ["command", "args", "type", "transportType", "disabled", "timeout"];
    let is_known = |entry: &Map<String, Value>| entry.keys().all(|key| known.contains(&&**key));
    let words = || -> Option<Vec<&str>> {
        let command = entry.get("command")?.as_str();
        let args = entry.get("args")?.as_array()?;
        std::iter::once(command).chain(args.iter().map(Value::as_str)).collect()
    };
    let Some(words) = words() else { return false };
    let old = Regex::new(OLD_COMMAND).expect("a valid pattern");
    old.is_match(&words.join(" "))
        && has("type", "stdio".into())
        && has("transportType", "stdio".into())
        && has("disabled", false.into())
        && has("timeout", 60.into())
        && is_known(entry)
}

/// Without the member, and without each list around it that is empty then.
/// Nothing if the file held nothing else.
fn cut(text: &str, path: &[Key], fresh: &str) -> Result<Option<String>, Refusal> {
    if text.replace("\r\n", "\n") == fresh {
        return Ok(None);
    }
    let mut rest = jsonc::remove(text, path)?;
    for depth in (1..path.len()).rev() {
        let parent = &path[..depth];
        let names: Vec<&str> = parent
            .iter()
            .filter_map(|key| match key {
                Key::Name(name) => Some(*name),
                Key::Place(_) => None,
            })
            .collect();
        if parts::is_empty(jsonc::member(&rest, &names)?.as_ref()) {
            rest = jsonc::remove(&rest, parent)?;
        }
    }
    Ok(Some(rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_the_entries_that_init_wrote() {
        let entry = |command: &str, args: &[&str]| json!({ "command": command, "args": args });
        for (command, args) in [
            ("codemap", &["mcp", "--watch"][..]),
            ("pnpm", &["exec", "codemap", "mcp", "--watch"]),
            ("npx", &["@stainless-code/codemap@^0.15.0", "mcp", "--watch"]),
            ("bunx", &["codemap", "mcp", "--watch", "--root", "${workspaceFolder}"]),
        ] {
            assert!(is_old_entry(&entry(command, args)), "{command} {args:?}");
        }
        assert!(!is_old_entry(&entry("codemap", &["mcp"])));
        assert!(!is_old_entry(&entry("npx", &["@stainless-code/codemap@next", "mcp", "--watch"])));
        let mut with_env = entry("codemap", &["mcp", "--watch"]);
        with_env["env"] = json!({});
        assert!(!is_old_entry(&with_env));
    }
}
