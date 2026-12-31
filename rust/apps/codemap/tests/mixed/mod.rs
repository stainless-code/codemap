//! Files of another language next to TypeScript ones that use the same names. Neither
//! can import the other, so what codemap says about the TypeScript files has to stay
//! as it is without the setting. A question that is only for one of them has to say so.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use tempfile::TempDir;

use crate::project::{self, Answer, codemap};

const SCRIPTS: [(&str, &str); 6] = [
    (
        "web/save.ts",
        "/** @deprecated */\nexport function save(x: number) { return load(x); }\nexport function load(x: number) { return x; }\nexport function lonely() { return 1; }\n",
    ),
    (
        "web/store.ts",
        "import { save } from './save';\nexport class Base { open() { return 1; } }\nexport class Store extends Base { put(x: number) { return save(x); } }\nexport class Shop extends Store { put(x: number) { return super.put(x); } }\n",
    ),
    (
        "web/use.ts",
        "import { save } from './save';\nimport { Store } from './store';\nexport function go() { const s = new Store(); s.put(1); return save(1); }\nexport const LIMIT = 3;\n",
    ),
    (
        "web/index.ts",
        "export * from './save';\nexport { Store as Default } from './store';\nexport { go } from './use';\n",
    ),
    ("web/save.test.ts", "import { save } from './save';\ntest('x', () => { save(2); });\n"),
    ("package.json", r#"{"name":"x","dependencies":{"react":"1"}}"#),
];

const GATES: &str = r#"[
    {"name":"unused","recipe":"exported-functions-without-callers","level":"warning"},
    {"name":"long","sql":"SELECT name FROM symbols WHERE body_line_count > 100","level":"warning"}
]"#;

/// What the tests need to know about the other language.
pub(crate) struct Mixed {
    /// `python` in the config.
    pub(crate) setting: &'static str,
    /// `Python`
    pub(crate) name: &'static str,
    /// `.py`
    pub(crate) ending: &'static str,
    pub(crate) files: &'static [(&'static str, &'static str)],
}

impl Mixed {
    pub(crate) fn project(&self, is_on: bool) -> (TempDir, PathBuf) {
        let (folder, root) = self.without_index(is_on);
        let run = codemap(&root, &["--full"]);
        assert_eq!(run.code, Some(0), "{}", run.err);
        (folder, root)
    }

    pub(crate) fn without_index(&self, is_on: bool) -> (TempDir, PathBuf) {
        let (folder, root) = project::make(false);
        let setting = if is_on { format!("\"{}\":true,", self.setting) } else { String::new() };
        let config = format!("{{{setting}\"gates\":{GATES}}}");
        let write = |path: &str, text: &str| {
            let file = root.join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, text).unwrap();
        };
        for (path, text) in SCRIPTS.iter().chain(self.files) {
            write(path, text);
        }
        write(".codemap/config.json", &config);
        (folder, root)
    }

    fn left_out(&self) -> String {
        let (files, name) =
            (self.files.iter().filter(|(path, _)| path.ends_with(self.ending)).count(), self.name);
        format!(
            "This answer is only about JavaScript and TypeScript, and leaves out {files} {name} files."
        )
    }

    /// Without rows and notes about its files, and without ids.
    fn about_typescript(&self, answer: &Answer) -> Value {
        self.without_own(serde_json::from_str(&answer.out).unwrap_or_else(|_| json!(answer.out)))
    }

    fn without_own(&self, value: Value) -> Value {
        match value {
            Value::Array(rows) => {
                // `app/save.py` and `app/save.py:3`
                let ends = ["\"", ":"].map(|end| format!("{}{end}", self.ending));
                let is_own = |row: &Value| {
                    let row = row.to_string();
                    ends.iter().any(|end| row.contains(end))
                };
                let others = rows.into_iter().filter(|row| !is_own(row));
                others.map(|row| self.without_own(row)).collect()
            }
            Value::Object(fields) => {
                let note = format!(" {} file", self.name);
                fields
                    .into_iter()
                    .filter(|(name, _)| !(name == "id" || name.ends_with("_id")))
                    .filter(|(_, value)| !value.as_str().is_some_and(|text| text.contains(&note)))
                    .map(|(name, value)| (name, self.without_own(value)))
                    .collect()
            }
            other => other,
        }
    }

    pub(crate) fn assert_that_answers_about_typescript_stay(&self) {
        let (without, with) = (self.project(false), self.project(true));
        let mut wrong = Vec::new();
        for question in questions() {
            let (before, after) = (codemap(&without.1, &question), codemap(&with.1, &question));
            let is_understood = !format!("{}{}", before.out, before.err).contains("for usage");
            assert!(is_understood, "{question:?}: {}{}", before.out, before.err);
            let expected = self.about_typescript(&before);
            let mut found = self.about_typescript(&after);
            if let Value::String(text) = &mut found {
                *text = text.replace(&format!("  {}\n", self.left_out()), "");
            }
            if found != expected || before.code != after.code {
                wrong.push(format!("{}\n- {expected}\n+ {found}", question.join(" ")));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n\n"));
    }

    /// `not_followed` answers may say that nobody follows the files. Nothing if the
    /// language is followed.
    pub(crate) fn assert_that_recipes_for_scripts_say_so(&self) {
        let (_folder, root) = self.project(true);
        let only_for_scripts = [
            "migrate-deprecated",
            "migrate-import-source",
            "package-mismatches",
            "package-usage",
            "rename-preview",
        ];
        let mut wrong = Vec::new();
        let summary = ["query", "--json", "--recipe", "index-summary"].map(ToOwned::to_owned);
        for question in questions().into_iter().chain([summary.to_vec()]) {
            let ["query", "--json", "--recipe", recipe, ..] =
                question.iter().map(String::as_str).collect::<Vec<_>>()[..]
            else {
                continue;
            };
            let said = codemap(&root, &question).err;
            let says_so = said.contains(&self.left_out());
            if says_so != only_for_scripts.contains(&recipe) || said.contains("doesn't follow") {
                wrong.push(format!("{recipe}: {said}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:?}");
    }
}

fn questions() -> Vec<Vec<String>> {
    let params = |recipe: &str| match recipe {
        "call-path" => "from=go,to=load",
        "copies-of-file" | "importers-of-file" => "target=web/save.ts",
        "find-by-param-type" => "type_text=number",
        "find-call-sites" => "callee=save",
        "find-decorator-usage" => "name=x",
        "find-export-sites" | "find-references" => "name=save",
        "find-import-sites" => "imported_name=save",
        "find-jsx-usages" => "component_name=A",
        "find-symbol-references" => "name=save,file_path=web/save.ts",
        "find-text" => "text=save,in=web",
        "migrate-deprecated" => "symbol=save,replacement=lonely",
        "migrate-import-source" => "old_source=./save,new_source=./save2",
        "migrate-jsx-prop" => "old_name=b,new_name=c",
        "public-api" => "entry=web/index.ts",
        "rename-preview" => "old=save,new=save2",
        "type-ancestors" => "symbol_name=Shop",
        "type-descendants" => "symbol_name=Base",
        _ => "",
    };
    let recipes = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../templates/recipes");
    let mut questions = Vec::new();
    for file in fs::read_dir(recipes).unwrap() {
        let name = file.unwrap().file_name().into_string().unwrap();
        // Counts what is in the index, whatever the language.
        let Some(recipe) = name.strip_suffix(".sql").filter(|name| *name != "index-summary") else {
            continue;
        };
        let mut question = vec!["query", "--json", "--recipe", recipe];
        match params(recipe) {
            "" => {}
            params => question.extend(["--params", params]),
        }
        questions.push(question.into_iter().map(ToOwned::to_owned).collect());
    }
    assert!(questions.len() > 40);
    let commands = [
        "impact save --in web/save.ts --json",
        "impact Store --in web/store.ts --json",
        "impact Store.put --in web/store.ts --json --direction down",
        "impact LIMIT --json",
        "impact web/save.ts --json",
        "explore Base",
        "explore Shop.put --in web/store.ts",
        "explore lonely --in web/save.ts",
        "trace --from go --to load",
        "affected web/save.ts --json",
        "rename load load2 --dry-run --json",
        "apply migrate-deprecated --params symbol=save,replacement=go --dry-run",
    ];
    questions.extend(commands.map(|line| line.split(' ').map(ToOwned::to_owned).collect()));
    questions
}
