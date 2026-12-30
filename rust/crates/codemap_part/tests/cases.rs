//! The expected files come from the TypeScript version, which is tested with the
//! same projects in `src/part-cases.test.ts`.

#![cfg(unix)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;

use codemap_index::modules;
use codemap_part::{Choice, Files, NoteKind, Question, Reason, choose};
use codemap_project::Config;
use codemap_project::config::Overrides;
use codemap_recipes::{Plan, Scope, Values};
use serde::Deserialize;
use serde_json::{Value, json};
use tempfile::TempDir;

#[derive(Deserialize)]
struct Case {
    name: String,
    write: BTreeMap<String, String>,
    #[serde(default)]
    link: BTreeMap<String, String>,
    ask: Ask,
    is: Value,
}

#[derive(Deserialize)]
struct Ask {
    anchor: String,
    params: Values,
    plan: Option<Around>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Around {
    scope: String,
    depth_param: Option<String>,
    prefix_params: Vec<String>,
}

struct Project {
    _folder: TempDir,
    top: PathBuf,
}

impl Project {
    fn new(write: &BTreeMap<String, String>, link: &BTreeMap<String, String>) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let project = Self { top: fs::canonicalize(folder.path()).unwrap(), _folder: folder };
        for (path, text) in write {
            fs::write(project.place(path), text).unwrap();
        }
        for (path, target) in link {
            symlink(target, project.place(path)).unwrap();
        }
        project
    }

    fn place(&self, path: &str) -> PathBuf {
        let place = self.top.join(path);
        fs::create_dir_all(place.parent().unwrap()).unwrap();
        place
    }

    fn choose(&self, question: &Question) -> Choice {
        let root = self.top.join("project");
        let state = root.join("state");
        let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
        choose(&config, &modules(&config), question).unwrap()
    }
}

fn question(ask: Ask, top: &str) -> Question {
    let mut values = ask.params;
    for value in values.values_mut() {
        if let Value::String(text) = value {
            *text = text.replace("<top>", top);
        }
    }
    match &*ask.anchor {
        "global" => Question::All,
        "symbol" => Question::mentions(&values),
        _ => Question::Files { values, plan: ask.plan.map(plan) },
    }
}

fn plan(Around { scope, depth_param, prefix_params }: Around) -> Plan {
    let scope = match &*scope {
        "neighbours" => Scope::Neighbours,
        "importers" => Scope::Importers,
        "calls" => Scope::Calls,
        "ancestors" => Scope::Ancestors,
        _ => Scope::Descendants,
    };
    Plan { scope, depth_param, prefix_params }
}

#[test]
fn chooses_the_files_of_the_typescript_version() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    for Case { name, write, link, ask, is: expected } in cases {
        let project = Project::new(&write, &link);
        let top = project.top.to_str().unwrap();
        let Choice { files, notes, .. } = project.choose(&question(ask, top));
        let files = match files {
            Files::Only(mut files) => {
                files.sort_unstable();
                json!(files)
            }
            Files::All(reason) => json!(name_of(reason)),
        };
        let notes: Vec<_> = notes
            .into_iter()
            .map(|note| (kind_of(note.kind), note.value.replace(top, "<top>")))
            .collect();
        assert_eq!(json!({ "files": files, "notes": notes }), expected, "{name}");
    }
}

fn name_of(reason: Reason) -> &'static str {
    match reason {
        Reason::Global => "global",
        Reason::NoAnchor => "no-anchor-value",
        Reason::AnchorsRejected => "anchors-rejected",
        Reason::UnresolvedImports => "unresolved-imports",
        Reason::NeedsIndex => "transitive-needs-index",
        Reason::NotSearchable => "name-not-searchable",
        Reason::TooCommon => "name-too-common",
    }
}

fn kind_of(kind: NoteKind) -> &'static str {
    match kind {
        NoteKind::OutsideRoot => "outside-root",
        NoteKind::LinkOutside => "symlink-outside",
        NoteKind::Link => "symlink",
        NoteKind::Missing => "missing",
        NoteKind::Folder => "directory",
        NoteKind::EmptyPrefix => "prefix-empty",
    }
}
