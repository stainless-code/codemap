//! The expected files come from the TypeScript version, which is tested with the
//! same projects in `src/plan-cases.test.ts`. `here` has the files of this version
//! where it does it otherwise, and `why`.

#![cfg(unix)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;

use codemap_db::rusqlite::types::Value as Cell;
use codemap_plan::{BadPath, NeedsAll, Plan};
use codemap_project::Config;
use codemap_project::config::Overrides;
use codemap_recipes::{Anchor, Param, ParamKind, Plan as Around, Recipe, Resolved, Scope, Values};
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
    here: Option<Here>,
}

/// Where this version is right with other files.
#[derive(Deserialize)]
struct Here {
    files: Value,
}

#[derive(Deserialize)]
struct Ask {
    anchor: String,
    params: Values,
    plan: Option<AskedPlan>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AskedPlan {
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

    fn config(&self) -> Config {
        let root = self.top.join("project");
        let state = root.join("state");
        Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap()
    }
}

/// A recipe with these parameters, and their values. That about a symbol is
/// `find-references`, which only reads files with the name.
fn recipe(ask: Ask, top: &str) -> (Recipe, Resolved) {
    let anchor = match &*ask.anchor {
        "global" => Anchor::Global,
        "symbol" => Anchor::Symbol,
        _ => Anchor::File,
    };
    let param = |name: &String| Param {
        name: name.clone(),
        kind: ParamKind::String,
        required: None,
        default: None,
        no_limit: None,
        changes_value: false,
        things: None,
        description: None,
    };
    let recipe = Recipe {
        id: "find-references".to_owned(),
        sql: "SELECT 1".to_owned(),
        description: None,
        body: None,
        actions: None,
        params: Some(ask.params.keys().map(param).collect()),
        category: None,
        identity: None,
        own_anchor: Some(anchor),
        plan: ask.plan.map(around),
        measure: None,
        group: None,
        is_own: false,
        shadows: false,
    };
    let cells = ask.params.values().map(|value| match value {
        Value::String(text) => Cell::Text(text.replace("<top>", top)),
        Value::Number(number) => number.as_i64().map_or(Cell::Null, Cell::Integer),
        _ => Cell::Null,
    });
    (recipe, Resolved(cells.collect()))
}

fn around(AskedPlan { scope, depth_param, prefix_params }: AskedPlan) -> Around {
    let scope = match &*scope {
        "neighbours" => Scope::Neighbours,
        "importers" => Scope::Importers,
        "calls" => Scope::Calls,
        "ancestors" => Scope::Ancestors,
        _ => Scope::Descendants,
    };
    Around { scope, depth_param, prefix_params }
}

#[test]
fn chooses_the_files_of_the_typescript_version() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    let mut different = Vec::new();
    for Case { name, write, link, ask, is: mut expected, here } in cases {
        if let Some(Here { files }) = here {
            expected["files"] = files;
        }
        let project = Project::new(&write, &link);
        let top = project.top.to_str().unwrap();
        let (recipe, values) = recipe(ask, top);
        let Plan { files, notes, .. } = Plan::make(&project.config(), &recipe, &values).unwrap();
        let files = files.map_or_else(|reason| json!(name_of(reason)), |files| json!(files));
        let notes: Vec<_> = notes
            .into_iter()
            .map(|note| (kind_of(note.problem), note.path.replace(top, "<top>")))
            .collect();
        let found = json!({ "files": files, "notes": notes });
        if found != expected {
            different.push(format!("{name}\n  here       {found}\n  TypeScript {expected}"));
        }
    }
    assert!(different.is_empty(), "{}", different.join("\n"));
}

fn name_of(reason: NeedsAll) -> &'static str {
    match reason {
        NeedsAll::Always => "global",
        NeedsAll::NoValue => "no-anchor-value",
        NeedsAll::AllValuesDropped => "anchors-rejected",
        NeedsAll::UnresolvedImports => "unresolved-imports",
        NeedsAll::WalkWithoutIndex => "transitive-needs-index",
        NeedsAll::NamePattern => "name-predicate-not-exact",
        NeedsAll::NameNotInText => "name-not-searchable",
        NeedsAll::NameTooCommon => "name-too-common",
        NeedsAll::CallsWithoutProvenance => "calls-without-provenance",
    }
}

fn kind_of(problem: BadPath) -> &'static str {
    match problem {
        BadPath::Outside => "outside-root",
        BadPath::LinkToOutside => "symlink-outside",
        BadPath::Link => "symlink",
        BadPath::Missing => "missing",
        BadPath::Folder => "directory",
        BadPath::StartsNoFile => "prefix-empty",
    }
}
