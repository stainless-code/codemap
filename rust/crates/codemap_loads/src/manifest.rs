//! What a `package.json` says about test runners, and which files its `imports`
//! and `exports` have for one name: `development` and `default`, or `browser` and
//! `node`.

use serde_json::Value;

use crate::config::{ALIASES, CHOICES, may_be_file, setup};
use crate::{Kind, Load};

/// The config of a test runner, as fields.
const RUNNERS: [&str; 3] = ["jest", "mocha", "ava"];
/// Behind them, a script names what Node or a test tool loads first.
const FLAGS: [&str; 5] = ["--import", "--require", "-r", "--loader", "--experimental-loader"];

const DEFAULT: &str = "default";
const TYPES: &str = "types";

pub(crate) fn loads(source: &str) -> Vec<Load> {
    let source = source.trim_start_matches('\u{feff}');
    let has = |words: &[&str]| words.iter().any(|word| source.contains(word));
    let names_setups = has(&RUNNERS) || has(&FLAGS);
    let has_conditions = has(&["\"imports\"", "\"exports\""]);
    if !names_setups && !has_conditions {
        return Vec::new();
    }
    let Ok(fields) = serde_json::from_str::<Value>(source) else { return Vec::new() };
    let mut loads = Vec::new();
    if names_setups {
        let named = setups(&fields).into_iter();
        loads.extend(named.filter(|name| may_be_file(name)).map(|name| setup(&name)));
    }
    if has_conditions {
        loads.extend(conditions(&fields));
    }
    loads
}

fn setups(fields: &Value) -> Vec<String> {
    let mut named = Vec::new();
    for runner in RUNNERS {
        add_texts(&fields[runner], &mut named);
    }
    let scripts = fields["scripts"].as_object().into_iter().flatten();
    for (_, script) in scripts.filter(|(name, _)| name.contains("test")) {
        named.extend(script.as_str().into_iter().flat_map(loaded_by_script));
    }
    named
}

fn loaded_by_script(script: &str) -> Vec<String> {
    let plain = |word: &str| word.trim_matches(['"', '\'', '\\']).to_owned();
    let words: Vec<String> = script.split_ascii_whitespace().map(plain).collect();
    let mut named = Vec::new();
    for (at, word) in words.iter().enumerate() {
        let (flag, value) = word.split_once('=').map_or((&**word, None), |(a, b)| (a, Some(b)));
        // Also `NODE_OPTIONS="--import ./a.mjs"`.
        let flag = if flag == "NODE_OPTIONS" { value.unwrap_or(flag) } else { flag };
        if FLAGS.contains(&flag.trim_matches(['"', '\''])) {
            let value = value.filter(|value| !value.contains('-') || value.contains('/'));
            named.extend(value.map(plain).or_else(|| words.get(at + 1).cloned()));
        }
    }
    named
}

fn add_texts(value: &Value, texts: &mut Vec<String>) {
    match value {
        Value::String(text) => texts.push(text.clone()),
        Value::Array(values) => values.iter().for_each(|value| add_texts(value, texts)),
        Value::Object(fields) => {
            let is_other = |key: &str| CHOICES.contains(&key) || ALIASES.contains(&key);
            let loads = fields.iter().filter(|(key, _)| !is_other(key));
            loads.for_each(|(_, value)| add_texts(value, texts));
        }
        _ => {}
    }
}

fn conditions(fields: &Value) -> Vec<Load> {
    let mut loads = Vec::new();
    let mut add = |name: &str, value: &Value| {
        let mut targets = Vec::new();
        add_targets(value, None, &mut targets);
        if targets.len() > 1 {
            loads.extend(targets.into_iter().map(|(target, condition)| Load {
                kind: Kind::Condition,
                name: Some(name.to_owned()),
                target: target.to_owned(),
                condition: Some(condition.to_owned()),
                line: None,
            }));
        }
    };
    for (name, value) in fields["imports"].as_object().into_iter().flatten() {
        add(name, value);
    }
    let Some(package) = fields["name"].as_str() else { return loads };
    match &fields["exports"] {
        Value::Object(exports) if exports.keys().any(|key| key.starts_with('.')) => {
            for (path, value) in exports {
                add(&format!("{package}{}", path.trim_start_matches('.')), value);
            }
        }
        all => add(package, all),
    }
    loads
}

/// Each once, with its condition.
fn add_targets<'a>(
    value: &'a Value,
    condition: Option<&'a str>,
    targets: &mut Vec<(&'a str, &'a str)>,
) {
    match value {
        Value::String(path) if path.starts_with("./") => {
            let condition = condition.unwrap_or(DEFAULT);
            match targets.iter_mut().find(|(known, _)| known == path) {
                // The types of a file say less than who runs it.
                Some((_, known)) if *known == TYPES => *known = condition,
                Some(_) => {}
                None => targets.push((path, condition)),
            }
        }
        Value::Array(values) => {
            for value in values {
                add_targets(value, condition, targets);
            }
        }
        Value::Object(conditions) => {
            for (name, value) in conditions {
                let name = Some(&**name).filter(|name| *name != DEFAULT);
                add_targets(value, condition.or(name), targets);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(source: &str) -> Vec<String> {
        let describe = |load: Load| {
            let name = load.name.map_or_else(String::new, |name| format!("{name} = "));
            format!("{} {name}{}", load.kind.as_str(), load.target)
        };
        loads(source).into_iter().map(describe).collect()
    }

    #[test]
    fn scripts_and_fields_name_setups() {
        let manifest = r#"{
          "scripts": {
            "test": "NODE_OPTIONS=\"--import ./a.mjs\" mocha -r ./b.js --require=./c.js",
            "build": "node --import ./d.mjs"
          },
          "jest": { "setupFiles": ["<rootDir>/e.ts"], "testMatch": ["./f.ts"], "verbose": true }
        }"#;
        let expected = ["setup <rootDir>/e.ts", "setup ./a.mjs", "setup ./b.js", "setup ./c.js"];
        assert_eq!(found(manifest), expected);
    }

    #[test]
    fn a_name_with_several_files_has_conditions() {
        let manifest = r##"{
          "name": "@me/a",
          "imports": { "#x": { "node": "./x.node.ts", "default": "./x.ts" }, "#y": "./y.ts" },
          "exports": {
            ".": { "development": "./src/index.ts", "import": { "default": "./dist/index.js" } },
            "./*": ["./src/*.ts", "./dist/*.js"],
            "./one": { "import": "./one.js", "require": "./one.js" }
          }
        }"##;
        let expected = [
            "condition #x = ./x.node.ts",
            "condition #x = ./x.ts",
            "condition @me/a = ./src/index.ts",
            "condition @me/a = ./dist/index.js",
            "condition @me/a/* = ./src/*.ts",
            "condition @me/a/* = ./dist/*.js",
        ];
        assert_eq!(found(manifest), expected);
        let one = r#"{ "name": "a", "exports": { "node": "./a.js", "default": "./b.js" } }"#;
        assert_eq!(found(one), ["condition a = ./a.js", "condition a = ./b.js"]);
        assert_eq!(found("{ \"exports\": "), [""; 0]);
    }

    #[test]
    fn a_file_has_the_condition_that_says_the_most() {
        let manifest = r##"{ "imports": { "#a": {
          "types": "./client.js",
          "worker": { "import": "./worker.mjs", "default": "./worker.cjs" },
          "browser": "./client.js",
          "default": ["./server.js", "./other.js"],
          "never": null
        } } }"##;
        let found: Vec<_> = loads(manifest)
            .into_iter()
            .map(|load| format!("{} {}", load.target, load.condition.unwrap()))
            .collect();
        let expected = [
            "./client.js browser",
            "./worker.mjs worker",
            "./worker.cjs worker",
            "./server.js default",
            "./other.js default",
        ];
        assert_eq!(found, expected);
    }
}
