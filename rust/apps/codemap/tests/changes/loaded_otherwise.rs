//! Tests that need a file without an import that leads to it.

use crate::repository::Project;

const TEST: &str = "import { test } from \"node:test\";\ntest(\"runs\", () => {});\n";
const NOTHING: [&str; 0] = [];

#[test]
fn every_usual_name_makes_a_test() {
    let endings = ["mjs", "mts", "cjs", "cts", "js", "ts"];
    let mut files = vec![("src/math.mjs".to_owned(), "export const add = 1;\n")];
    for ending in endings {
        files.push((format!("test/{ending}.test.{ending}"), "import \"../src/math.mjs\";\n"));
        files.push((format!("test/{ending}.spec.{ending}"), "import \"../src/math.mjs\";\n"));
    }
    let files: Vec<(&str, &str)> = files.iter().map(|(path, text)| (&**path, *text)).collect();
    let project = Project::new(&files);
    assert_eq!(project.affected(&["src/math.mjs"]).len(), 2 * endings.len());
}

#[test]
fn a_file_that_takes_the_test_function_is_a_test() {
    let project = Project::new(&[
        ("src/math.mjs", "export const add = 1;\n"),
        (
            "checks/space.mjs",
            "import * as tools from \"node:test\";\nimport \"../src/math.mjs\";\ntools.test(\"adds\", () => {});\n",
        ),
        (
            "checks/other.mjs",
            "import check from \"node:test\";\nimport \"../src/math.mjs\";\ncheck(\"adds\", () => {});\n",
        ),
        // They only help tests.
        (
            "checks/help.mjs",
            "import { mock } from \"node:test\";\nimport \"../src/math.mjs\";\nmock.reset();\n",
        ),
        (
            "checks/base.mjs",
            "import { test } from \"vitest\";\nimport \"../src/math.mjs\";\nexport const slow = test.extend({});\n",
        ),
    ]);
    assert_eq!(project.affected(&["src/math.mjs"]), ["checks/other.mjs", "checks/space.mjs"]);
}

/// Each in a file `run.mjs` that a test imports.
#[test]
fn a_file_that_code_names_by_its_path_is_loaded() {
    for (code, loaded) in [
        ("new Worker(new URL(\"./made/work.mjs\", import.meta.url));", "src/made/work.mjs"),
        (
            "new SharedWorker(new URL(\n  './made/work.mjs',\n  import.meta.url,\n));",
            "src/made/work.mjs",
        ),
        ("new Worker(\"./made/work.js\");", "src/made/work.ts"),
        ("new Worker(\"./src/made/work.mjs\");", "src/made/work.mjs"),
        ("fork(\"./made/work\");", "src/made/work.js"),
        ("navigator.serviceWorker.register(\"./made/work.js\");", "src/made/work.js"),
        ("require.resolve(\"./made/work\");", "src/made/work.cjs"),
        ("import.meta.resolve(\"./made/work.mjs\");", "src/made/work.mjs"),
        ("createRequire(import.meta.url)(\"./made/work.cjs\");", "src/made/work.cjs"),
        ("fork(path.join(__dirname, \"made/work.js\"));", "src/made/work.js"),
        ("read(new URL(\"./made/page.html\", import.meta.url));", "src/made/page.html"),
    ] {
        let project = Project::new(&[
            ("package.json", "{}"),
            (loaded, "export {};\n"),
            ("src/run.mjs", &format!("export function run() {{\n  {code}\n}}\n")),
            ("test/run.test.mjs", &format!("import {{ run }} from \"../src/run.mjs\";\n{TEST}")),
            ("test/other.test.mjs", TEST),
        ]);
        assert_eq!(project.affected(&[loaded]), ["test/run.test.mjs"], "{code}");
    }
}

#[test]
fn only_a_path_that_is_loaded_counts() {
    let project = Project::new(&[
        ("src/work.mjs", "export {};\n"),
        (
            "src/run.mjs",
            "// new Worker(\"./work.mjs\")\nconsole.log(\"./work.mjs\", new Worker(\"./other.mjs\"));\n",
        ),
        ("test/run.test.mjs", &format!("import \"../src/run.mjs\";\n{TEST}")),
    ]);
    assert_eq!(project.affected(&["src/work.mjs"]), NOTHING);
}

/// The first is the config. `env.mjs` is what the setup file imports.
#[test]
fn a_setup_file_reaches_all_tests_of_its_config() {
    for (config, text) in [
        (
            "app/vitest.config.ts",
            "export default { test: { setupFiles: [\"./test/setup.mjs\"] } };",
        ),
        ("app/vitest.config.mts", "export default { test: { globalSetup: \"test/setup\" } };"),
        (
            "app/vite.config.ts",
            "export default { test: { setupFiles: resolve(__dirname, \"test/setup.mjs\") } };",
        ),
        (
            "app/jest.config.js",
            "module.exports = { setupFilesAfterEnv: [\"<rootDir>/test/setup.mjs\"] };",
        ),
        (
            "app/config/jest.config.json",
            r#"{ "rootDir": "..", "globalTeardown": "<rootDir>/test/setup.mjs" }"#,
        ),
        ("app/package.json", r#"{ "jest": { "testEnvironment": "./test/setup.mjs" } }"#),
        (
            "app/package.json",
            r#"{ "scripts": { "test": "node --test --import ./test/setup.mjs" } }"#,
        ),
        ("app/package.json", r#"{ "scripts": { "test:unit": "mocha -r=test/setup.mjs src" } }"#),
        ("app/.mocharc.json", r#"{ "require": ["./test/setup.mjs"] }"#),
        ("app/.mocharc.yml", "require:\n  - ./test/setup.mjs\n"),
    ] {
        let mut files = vec![
            ("app/src/env.mjs", "export const env = 1;\n"),
            ("app/test/setup.mjs", "import { env } from \"../src/env.mjs\";\nenv;\n"),
            ("app/test/app.test.mjs", TEST),
            ("other/package.json", "{}"),
            ("other/other.test.mjs", TEST),
            (config, text),
        ];
        if config != "app/package.json" {
            files.push(("app/package.json", "{}"));
        }
        let project = Project::new(&files);
        for changed in ["app/src/env.mjs", "app/test/setup.mjs"] {
            assert_eq!(
                project.affected(&[changed]),
                ["app/test/app.test.mjs"],
                "{changed}, {text}"
            );
        }
        if config != "app/package.json" {
            assert_eq!(project.affected(&[config]), ["app/test/app.test.mjs"], "{config}");
        }
        let answer = project.codemap(&["affected", "app/src/env.mjs"]);
        assert!(answer.notes.contains("the test runner loads"), "{}", answer.notes);
    }
}

#[test]
fn a_config_that_another_file_completes_counts_too() {
    let project = Project::new(&[
        ("package.json", "{}"),
        ("test/setup.ts", "export {};\n"),
        ("shared/base.ts", "export const base = { setupFiles: [\"../test/setup.ts\"] };\n"),
        (
            "vitest.config.ts",
            "import { base } from \"./shared/base\";\nexport default { test: base };\n",
        ),
        ("a.test.ts", TEST),
    ]);
    assert_eq!(project.affected(&["test/setup.ts"]), ["a.test.ts"]);
}

#[test]
fn a_setup_file_that_only_the_run_knows_leaves_the_answer_open() {
    let project = Project::new(&[
        ("package.json", "{}"),
        ("src/a.ts", "export const a = 1;\n"),
        ("vitest.config.ts", "export default { test: {\n  setupFiles: findSetups(),\n} };\n"),
        ("a.test.ts", TEST),
    ]);
    let answer = project.codemap(&["affected", "src/a.ts", "--json", "--with-summary"]);
    assert!(answer.out.contains("\"terminated_by\":\"unresolved\""), "{}", answer.out);
    let notes = project.codemap(&["affected", "src/a.ts"]).notes;
    assert!(notes.contains("`vitest.config.ts:2` sets `setupFiles`"), "{notes}");
    assert!(!notes.contains("No test file imports"), "{notes}");
}

#[test]
fn a_mock_beside_the_file_reaches_who_asks_for_it() {
    let mock = |call: &str| format!("import {{ vi }} from \"vitest\";\n{call};\n{TEST}");
    let project = Project::new(&[
        ("package.json", r#"{ "dependencies": { "axios": "1" } }"#),
        ("src/api.ts", "export const get = 1;\n"),
        ("src/__mocks__/api.ts", "export const get = 2;\n"),
        ("__mocks__/axios.ts", "export default 1;\n"),
        ("src/load.ts", "import axios from \"axios\";\nexport const load = axios;\n"),
        ("test/api.test.ts", &mock("vi.mock(\"../src/api.ts\")")),
        ("test/short.test.ts", &mock("jest.mock('../src/api')")),
        ("test/alias.test.ts", &mock("vi.mock(import(\"@/api\"))")),
        ("test/axios.test.ts", &mock("vi.mock(\"axios\")")),
        // Jest takes the mock of a package without a call.
        ("test/load.test.ts", &format!("import \"../src/load\";\n{TEST}")),
        ("test/other.test.ts", &mock("vi.mock(\"../src/other\")")),
    ]);
    let found = project.affected(&["src/__mocks__/api.ts"]);
    assert_eq!(found, ["test/alias.test.ts", "test/api.test.ts", "test/short.test.ts"]);
    let found = project.affected(&["__mocks__/axios.ts"]);
    assert_eq!(found, ["test/axios.test.ts", "test/load.test.ts"]);
}

/// Which target counts depends on how somebody runs it.
#[test]
fn every_condition_of_a_package_counts() {
    let project = Project::new(&[
        (
            "lib/package.json",
            r##"{
          "name": "lib",
          "imports": {
            "#is-dev": { "development": "./src/true.ts", "default": "./src/false.ts" },
            "#env/*": { "node": "./src/node/*.ts", "default": "./src/web/*.ts" }
          },
          "exports": { "./log": { "browser": "./src/web/log.ts", "default": "./src/node/log.ts" } }
        }"##,
        ),
        ("package.json", r#"{ "workspaces": ["lib", "app"] }"#),
        ("lib/src/true.ts", "export default true;\n"),
        ("lib/src/false.ts", "export default false;\n"),
        ("lib/src/node/log.ts", "export const log = 1;\n"),
        ("lib/src/web/log.ts", "export const log = 2;\n"),
        ("lib/dev.test.ts", &format!("import dev from \"#is-dev\";\ndev;\n{TEST}")),
        ("lib/env.test.ts", &format!("export {{ log }} from \"#env/log\";\n{TEST}")),
        ("app/package.json", r#"{ "name": "app", "dependencies": { "lib": "workspace:*" } }"#),
        ("app/log.test.ts", &format!("import {{ log }} from \"lib/log\";\nlog;\n{TEST}")),
    ]);
    for (file, test) in [("true", "lib/dev.test.ts"), ("false", "lib/dev.test.ts")] {
        assert_eq!(project.affected(&[&format!("lib/src/{file}.ts")]), [test], "{file}");
    }
    for file in ["node", "web"] {
        let found = project.affected(&[&format!("lib/src/{file}/log.ts")]);
        assert_eq!(found, ["app/log.test.ts", "lib/env.test.ts"], "{file}");
    }
}

#[test]
fn a_runtime_for_jsx_is_loaded_by_each_file_with_jsx() {
    let project = Project::new(&[
        ("src/jsx/jsx-dev-runtime.ts", "export const jsxDEV = 1;\n"),
        ("a.test.tsx", TEST),
        ("b.test.ts", TEST),
    ]);
    assert_eq!(project.affected(&["src/jsx/jsx-dev-runtime.ts"]), ["a.test.tsx"]);
}

#[test]
fn a_program_that_code_starts_is_loaded() {
    for code in [
        "import { spawnSync } from \"node:child_process\";\nspawnSync(\"node\", [\"app/bin/cli.mjs\", \"--help\"]);",
        "import { execSync } from \"child_process\";\nexecSync(\"node ./bin/cli.mjs --help\");",
        "import { join } from \"node:path\";\nconst place = join(root, \"app/bin/cli.mjs\");\nawait import(place);",
    ] {
        let project = Project::new(&[
            ("package.json", "{}"),
            ("app/package.json", "{}"),
            ("app/bin/cli.mjs", "export {};\n"),
            ("app/test/cli.test.mjs", &format!("{code}\n{TEST}")),
            ("app/test/other.test.mjs", "console.log(\"app/bin/cli.mjs\");\n"),
        ]);
        assert_eq!(project.affected(&["app/bin/cli.mjs"]), ["app/test/cli.test.mjs"], "{code}");
    }
}

#[test]
fn what_a_config_only_chooses_or_renames_is_not_loaded_by_all() {
    let config = r#"export default {
      resolve: { alias: { "@app": "./src/app", clock: "./test/clock.ts" } },
      test: { include: ["src/**"], coverage: { exclude: ["src/app/main.ts"] } },
    };"#;
    let project = Project::new(&[
        ("package.json", "{}"),
        ("vitest.config.ts", config),
        ("src/app/main.ts", "export const main = 1;\n"),
        ("test/clock.ts", "export const now = 1;\n"),
        ("test/main.test.ts", &format!("import {{ main }} from \"@app/main\";\nmain;\n{TEST}")),
        ("test/clock.test.ts", &format!("import {{ now }} from \"clock\";\nnow;\n{TEST}")),
        ("test/other.test.ts", TEST),
    ]);
    assert_eq!(project.affected(&["src/app/main.ts"]), ["test/main.test.ts"]);
    assert_eq!(project.affected(&["test/clock.ts"]), ["test/clock.test.ts"]);
}

/// What it is, the files that it writes or deletes, a file, and the tests that
/// need that file then.
type Step<'a> = (&'a str, &'a [(&'a str, Option<&'a str>)], &'a str, &'a [&'a str]);

/// Each step changes some files, and says which tests need a file then. The
/// index of the steps before has to say the same as a new one.
#[test]
fn an_index_keeps_up_with_what_loads_a_file() {
    let config = |setup: &str| format!("export default {{ test: {{ setupFiles: [{setup}] }} }};\n");
    let mock =
        |path: &str| format!("import {{ vi }} from \"vitest\";\nvi.mock(\"{path}\");\n{TEST}");
    let run = |path: &str| format!("new Worker(new URL(\"{path}\", import.meta.url));\n");
    let project = Project::new(&[
        ("package.json", "{}"),
        ("setup.ts", "export {};\n"),
        ("late.ts", "export {};\n"),
        ("src/api.ts", "export const get = 1;\n"),
        ("src/__mocks__/api.ts", "export const get = 2;\n"),
        ("src/run.ts", "export {};\n"),
        ("src/work.ts", "export {};\n"),
        ("a.test.ts", TEST),
        ("run.test.ts", &format!("import \"./src/run\";\n{TEST}")),
    ]);
    let all = ["a.test.ts", "run.test.ts"];
    let run_test = ["run.test.ts"];
    let (vitest, vite) = ("vitest.config.ts", "vite.config.ts");
    let steps: &[Step] = &[
        ("nothing loads it", &[], "setup.ts", &[]),
        ("a config comes", &[(vitest, Some(&config("\"./setup.ts\"")))], "setup.ts", &all),
        ("it changes", &[(vitest, Some(&config("\"./late.ts\"")))], "setup.ts", &[]),
        ("its new file", &[], "late.ts", &all),
        ("another one comes", &[(vite, Some(&config("\"./setup.ts\"")))], "setup.ts", &[]),
        ("which counts alone", &[(vitest, None)], "setup.ts", &all),
        ("it goes too", &[(vite, None)], "setup.ts", &[]),
        (
            "a part of a config comes",
            &[
                ("base.ts", Some("export const files = [\"./setup.ts\"];\n")),
                (
                    vitest,
                    Some(&format!("import {{ files }} from \"./base\";\n{}", config("...files"))),
                ),
            ],
            "setup.ts",
            &all,
        ),
        ("the part changes", &[("base.ts", Some("export const files = [];\n"))], "setup.ts", &[]),
        ("the config goes", &[(vitest, None)], "setup.ts", &[]),
        (
            "a script names it",
            &[("package.json", Some(r#"{ "scripts": { "test": "node --import ./setup.ts" } }"#))],
            "setup.ts",
            &all,
        ),
        ("no more", &[("package.json", Some("{}"))], "setup.ts", &[]),
        (
            "a condition leads to a file",
            &[
                (
                    "package.json",
                    Some(
                        r##"{ "imports": { "#it": { "browser": "./src/work.ts", "default": "./src/api.ts" } } }"##,
                    ),
                ),
                ("src/run.ts", Some("import \"#it\";\n")),
            ],
            "src/work.ts",
            &run_test,
        ),
        ("it goes", &[("package.json", Some("{}"))], "src/work.ts", &[]),
        (
            "a mock is asked for",
            &[("a.test.ts", Some(&mock("./src/api")))],
            "src/__mocks__/api.ts",
            &["a.test.ts"],
        ),
        ("another one", &[("a.test.ts", Some(&mock("./src/other")))], "src/__mocks__/api.ts", &[]),
        ("a worker comes", &[("src/run.ts", Some(&run("./work.ts")))], "src/work.ts", &run_test),
        (
            "the worker gets another name, and only the code knows it",
            &[("src/run.ts", Some(&run("./job.ts")))],
            "src/work.ts",
            &[],
        ),
        (
            "then the file has it",
            &[("src/work.ts", None), ("src/job.ts", Some("export {};\n"))],
            "src/job.ts",
            &run_test,
        ),
        ("the test goes", &[("run.test.ts", None)], "src/job.ts", &[]),
    ];
    assert!(project.codemap(&["--full"]).is_success);
    for (step, files, changed, tests) in steps {
        for (path, text) in *files {
            match text {
                Some(text) => project.write(&[(path, text)]),
                None => std::fs::remove_file(project.root.join(path)).unwrap(),
            }
        }
        assert_eq!(project.affected(&[changed]), *tests, "{step}");
        let new = tempfile::tempdir().unwrap();
        let state = new.path().to_str().unwrap();
        assert_eq!(project.affected(&[changed, "--state-dir", state]), *tests, "{step}, new");
    }
}

#[test]
fn a_name_in_a_text_loads_a_module_in_python() {
    let project = Project::new(&[
        (".codemap/config.json", "{ \"python\": true }"),
        ("app/__init__.py", ""),
        ("app/mail.py", "def send(): ...\n"),
        ("app/queue.py", "class Queue: ...\n"),
        ("app/main.py", "queue = \"app.queue:Queue\"\n"),
        ("app/lonely.py", "def alone(): ...\n"),
        (
            "tests/test_mail.py",
            "from unittest.mock import patch\n\n@patch(\n    \"app.mail.send\"\n)\ndef test_mail(send):\n    pass\n",
        ),
        ("tests/test_main.py", "import app.main\n\ndef test_main():\n    pass\n"),
        // Neither of them is the whole name.
        (
            "tests/test_other.py",
            "# \"app.lonely\"\ndef test_other():\n    assert \"see app.lonely\"\n",
        ),
    ]);
    assert_eq!(project.affected(&["app/mail.py"]), ["tests/test_mail.py"]);
    assert_eq!(project.affected(&["app/queue.py"]), ["tests/test_main.py"]);
    assert_eq!(project.affected(&["app/lonely.py"]), NOTHING);

    std::fs::remove_file(project.root.join("app/mail.py")).unwrap();
    assert_eq!(project.affected(&["app/mail.py"]), ["tests/test_mail.py"]);
}
