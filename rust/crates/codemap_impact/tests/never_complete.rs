//! `impact` must not call its list of callers complete when it isn't. This tries
//! every way to use a function that `never-complete.json` can put together.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeMap;
use std::fs;
use std::mem;
use std::path::Path;

use codemap_impact::{Directions, ImpactQuestion, find_impact};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;
use serde::Deserialize;

#[derive(Deserialize)]
struct Parts {
    /// How a file hands a function out. `NAME` is the name of the function.
    leaves: BTreeMap<String, Leaves>,
    /// How another file gets hold of `EXPORT`.
    arrives: BTreeMap<String, Arrives>,
    /// What it does with the `VALUE`, for each kind of thing.
    uses: BTreeMap<String, BTreeMap<String, String>>,
}

#[derive(Deserialize)]
struct Leaves {
    files: BTreeMap<String, String>,
    export: String,
    /// What leads from there to the object with the function: `.part`
    #[serde(default)]
    part: String,
    is: String,
}

#[derive(Deserialize)]
struct Arrives {
    statement: String,
    /// The same for a default export, if it is written in another way.
    #[serde(rename = "ofDefault")]
    of_default: Option<String>,
    value: String,
    barrel: Option<String>,
}

struct Case {
    title: String,
    files: Vec<(String, String)>,
}

fn cases() -> Vec<Case> {
    let Parts { leaves, arrives, uses } =
        serde_json::from_str(include_str!("never-complete.json")).unwrap();
    let mut cases = Vec::new();
    for (how_it_leaves, lib) in &leaves {
        for (how_it_arrives, arrive) in &arrives {
            // Nobody explains the alias, so these would be about nothing.
            if lib.files.contains_key("in.ts") && how_it_arrives.contains("alias") {
                continue;
            }
            let uses = &uses[&lib.is];
            let in_component =
                how_it_arrives.starts_with("import {").then(|| ("a component", &uses["a call"]));
            let all = uses.iter().map(|(name, code)| (name.as_str(), "use.ts", code));
            let all = all.chain(in_component.map(|(name, code)| (name, "use.vue", code)));
            for (how_it_is_used, file, code) in all {
                let mut files = lib.files.clone();
                files.extend(arrive.barrel.clone().map(|code| ("barrel.ts".to_owned(), code)));
                files.insert(file.to_owned(), arrive.code(lib, code, file));
                let files = files
                    .into_iter()
                    .map(|(path, code)| (path, code.replace("EXPORT", &lib.export)))
                    .collect();
                let title = format!("{how_it_leaves}, {how_it_arrives}, {how_it_is_used}");
                cases.push(Case { title, files });
            }
        }
    }
    cases
}

impl Arrives {
    fn code(&self, lib: &Leaves, code: &str, file: &str) -> String {
        let of_default = self.of_default.as_ref().filter(|_| lib.export == "default");
        let statement = of_default.unwrap_or(&self.statement);
        let code = code.replace("VALUE", &format!("{}{}", self.value, lib.part));
        let code = if statement.starts_with("import") {
            format!("{statement}\nexport function user() {{\n  {code}\n}}")
        } else {
            format!("export async function user() {{\n  {statement}\n  {code}\n}}")
        };
        if file == "use.vue" {
            format!("<script>\n{code}\n</script>\n<template lang=\"pug\"></template>")
        } else {
            code
        }
    }
}

fn write(root: &Path, path: &str, code: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, code).unwrap();
}

#[test]
fn a_list_that_leaves_out_a_use_is_not_called_complete() {
    // Some questions look at the whole project, so small ones are quicker.
    const CASES_IN_A_PROJECT: usize = 200;
    let mut cases = cases();
    assert!(cases.len() > 1000, "{}", cases.len());
    // An import that leads nowhere is a doubt for all things with its name.
    let doubtful: Vec<_> = cases.extract_if(.., |case| case.title.contains(" alias ")).collect();
    let projects = doubtful.chunks(CASES_IN_A_PROJECT).chain(cases.chunks(CASES_IN_A_PROJECT));
    let (mut complete, mut wrong) = (0, Vec::new());
    for found in projects.map(ask) {
        complete += found.0;
        wrong.extend(found.1);
    }
    assert_eq!(wrong, Vec::<String>::new());
    assert!(complete > 0, "no answer says any more that its list is complete");
}

/// How many answers call their list complete, and for which cases that is wrong.
fn ask(cases: &[Case]) -> (usize, Vec<String>) {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    write(&root, "package.json", "{}");
    write(
        &root,
        "whole.ts",
        "export const all = await import(path());\nconst some = require(path());\n",
    );
    for (index, case) in cases.iter().enumerate() {
        for (path, code) in &case.files {
            let code = code.replace("NAME", &format!("name{index}"));
            write(&root, &format!("case{index}/{path}"), &format!("{code}\n"));
        }
    }
    let state = root.join(".codemap");
    fs::create_dir_all(&state).unwrap();
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let db = open_current(&config, &need, &mut |_| ()).unwrap().db;
    // Otherwise each question prepares all its statements again.
    db.set_prepared_statement_cache_capacity(200);

    let mut complete = 0;
    let mut wrong = Vec::new();
    for (index, Case { title, .. }) in cases.iter().enumerate() {
        let (target, folder) = (format!("name{index}"), format!("case{index}/"));
        for in_path in [None, Some(&*folder)] {
            let question = ImpactQuestion {
                target: &target,
                in_path,
                direction: Directions::Up,
                ..ImpactQuestion::default()
            };
            let mut impact = find_impact(&db, Some(&config), &question).unwrap();
            if !mem::take(&mut impact.answer).contains("codemap knows of no") {
                continue;
            }
            complete += 1;
            let facts = serde_json::to_string(&impact).unwrap();
            let names = |file: &str| facts.contains(&format!("{folder}{file}"));
            if !names("use.") && !names("barrel.") {
                wrong.push(format!("{title}, --in {in_path:?}"));
            }
        }
    }
    (complete, wrong)
}
