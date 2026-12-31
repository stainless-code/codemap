//! What went wrong in other tools that choose tests or judge a change, asked of
//! this one. `rust/tasks/lessons.md` has the reports.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use tempfile::TempDir;

struct Project {
    folder: TempDir,
    root: PathBuf,
}

struct Answer {
    is_success: bool,
    out: String,
    notes: String,
}

fn run(program: &str, root: &Path, args: &[&str], input: &str) -> Answer {
    let mut command = Command::new(program);
    for (name, _) in std::env::vars_os() {
        let name = name.to_string_lossy().into_owned();
        if name.starts_with("GIT_") || name.starts_with("CODEMAP_") {
            command.env_remove(name);
        }
    }
    command.current_dir(root).args(args).stdin(Stdio::piped());
    let mut started = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    // Not everybody reads it.
    drop(started.stdin.take().unwrap().write_all(input.as_bytes()));
    let output = started.wait_with_output().unwrap();
    Answer {
        is_success: output.status.success(),
        out: String::from_utf8(output.stdout).unwrap(),
        notes: String::from_utf8(output.stderr).unwrap(),
    }
}

impl Project {
    fn new(files: &[(&str, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap().join("project");
        fs::create_dir(&root).unwrap();
        let project = Self { folder, root };
        project.git(&["init", "-q", "-b", "main"]);
        project.write(&[(".gitignore", ".codemap/index*\n.codemap/audit-cache\n")]);
        project.write(files);
        project.commit();
        project
    }

    fn at(&self, root: PathBuf) -> Self {
        Self { folder: tempfile::tempdir_in(self.folder.path()).unwrap(), root }
    }

    fn write(&self, files: &[(&str, &str)]) {
        for (path, text) in files {
            let path = self.root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }

    fn git(&self, args: &[&str]) -> String {
        let settings = [
            "user.name=t",
            "user.email=t@example.com",
            "commit.gpgsign=false",
            "protocol.file.allow=always",
        ];
        let settings = settings.iter().flat_map(|setting| ["-c", setting]);
        let args: Vec<&str> = settings.chain(args.iter().copied()).collect();
        let answer = run("git", &self.root, &args, "");
        assert!(answer.is_success, "{args:?}: {}", answer.notes);
        answer.out
    }

    fn commit(&self) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", "change"]);
    }

    fn codemap(&self, args: &[&str]) -> Answer {
        run(env!("CARGO_BIN_EXE_codemap"), &self.root, args, "")
    }

    /// The tests that `affected` names, for these arguments.
    fn affected(&self, args: &[&str]) -> Vec<String> {
        let answer = self.codemap(&[&["affected"], args].concat());
        assert!(answer.is_success, "{}", answer.notes);
        tests_in(&answer)
    }
}

fn tests_in(answer: &Answer) -> Vec<String> {
    answer
        .out
        .split_terminator('\n')
        .map(|line| line.split('\t').next().unwrap().to_owned())
        .collect()
}

const TEST: &str = "import { x } from \"./x\";\nit(\"x\", () => x);\n";
const NOTHING: [&str; 0] = [];

/// A picture, a query or a file that the settings leave out is imported like any
/// other.
#[test]
fn a_file_that_is_not_indexed_has_importers_too() {
    let project = Project::new(&[
        ("logo.svg", "<svg/>"),
        ("query.graphql", "query { a }"),
        ("lazy.txt", "1"),
        ("shown.md", "1"),
        ("unused.txt", "1"),
        ("generated/client.ts", "export const client = 1;\n"),
        ("client.ts", "export * from \"./generated/client\";\n"),
        ("client.test.ts", "import { client } from \"./client\";\nit(\"c\", () => client);\n"),
        (
            "x.ts",
            "import logo from \"./logo.svg\";\nexport { q } from \"./query.graphql\";\nexport const x = [logo, () => import(\"./lazy.txt\")];\n",
        ),
        ("x.test.ts", TEST),
        (
            "direct.test.ts",
            "import { client } from \"./generated/client\";\nit(\"c\", () => client);\n",
        ),
        (".codemap/config.json", r#"{ "excludeDirNames": ["generated"] }"#),
    ]);
    let clients = ["direct.test.ts", "client.test.ts"];
    for is_indexed in [false, true] {
        if is_indexed {
            assert!(project.codemap(&["--full"]).is_success);
        }
        for path in ["logo.svg", "query.graphql", "lazy.txt"] {
            assert_eq!(project.affected(&[path]), ["x.test.ts"], "{path}, {is_indexed}");
        }
        assert_eq!(project.affected(&["generated/client.ts"]), clients);
        assert_eq!(project.affected(&["generated"]), clients);
        assert_eq!(project.affected(&["shown.md", "unused.txt"]), NOTHING);
    }
    let one_step = ["logo.svg", "--params", "max_depth=1"];
    assert_eq!(project.affected(&one_step), NOTHING);
}

#[test]
fn a_submodule_that_moved_has_importers() {
    let library = Project::new(&[("x.ts", "export const x = 1;\n")]);
    let project = Project::new(&[("a.test.ts", &TEST.replace("./x", "./library/x"))]);
    project.git(&["submodule", "add", "-q", library.root.to_str().unwrap(), "library"]);
    project.commit();
    library.write(&[("x.ts", "export const x = 2;\n")]);
    library.commit();
    project.at(project.root.join("library")).git(&["pull", "-q"]);
    assert_eq!(project.affected(&[]), ["a.test.ts"]);
}

/// `git diff --name-only | codemap affected --stdin`
#[test]
fn names_that_git_puts_in_quotes_are_read() {
    let mut names = vec!["año", "src/中文/a b", "it's", "#1", "{a,b}", "[id]/(group)/@x"];
    if cfg!(not(windows)) {
        names.extend(["say \"hi\"", "tab\there", "back\\slash"]);
    }
    let paths: Vec<_> =
        names.iter().map(|name| [".ts", ".test.ts"].map(|e| format!("{name}{e}"))).collect();
    let project = Project::new(&[]);
    let write = |text: &str| {
        for [path, test] in &paths {
            let own = Path::new(path).file_stem().unwrap().to_str().unwrap();
            let own = own.replace('\\', "\\\\").replace('"', "\\\"").replace('\t', "\\t");
            project.write(&[(path, text), (test, &TEST.replace("./x", &format!("./{own}")))]);
        }
    };
    write("export const x = 1;\n");
    project.commit();
    write("export const x = 2;\n");
    let diff = project.git(&["diff", "--name-only"]);
    assert!(diff.contains("\\303"), "Git quotes: {diff}");
    let answer = run(env!("CARGO_BIN_EXE_codemap"), &project.root, &["affected", "--stdin"], &diff);
    let mut expected: Vec<_> = paths.iter().map(|[_, test]| test.clone()).collect();
    expected.sort_unstable();
    let mut found: Vec<_> = answer
        .out
        .split_terminator('\n')
        .map(|line| line.rsplit_once("\t(").unwrap().0.to_owned())
        .collect();
    found.sort_unstable();
    assert_eq!(found, expected);
}

const BASES: [&[&str]; 4] = [
    &["affected", "--changed-since"],
    &["query", "--json", "SELECT 1", "--changed-since"],
    &["changes", "--base"],
    &["gate", "--base"],
];

#[test]
fn a_shallow_clone_says_what_helps() {
    let project = Project::new(&[("x.ts", "")]);
    project.git(&["checkout", "-q", "-b", "feature"]);
    project.write(&[("y.ts", "")]);
    project.commit();
    let shallow = project.folder.path().join("shallow");
    let source = format!("file://{}", project.root.display());
    let to = shallow.to_str().unwrap();
    project.git(&[
        "clone",
        "-q",
        "--depth",
        "1",
        "--no-single-branch",
        "-b",
        "feature",
        &source,
        to,
    ]);
    let shallow = project.at(shallow);
    for command in BASES {
        let answer = shallow.codemap(&[command, &["origin/main"]].concat());
        let said = answer.notes + &answer.out;
        assert!(!answer.is_success, "{command:?}");
        assert!(said.contains("git fetch --unshallow"), "{command:?}: {said}");
    }
}

#[test]
fn a_clone_without_the_branch_names_the_one_of_origin() {
    let project = Project::new(&[("x.ts", "")]);
    project.git(&["checkout", "-q", "-b", "feature"]);
    let to = project.folder.path().join("clone");
    project.git(&[
        "clone",
        "-q",
        "-b",
        "feature",
        project.root.to_str().unwrap(),
        to.to_str().unwrap(),
    ]);
    let clone = project.at(to);
    for command in BASES {
        let answer = clone.codemap(&[command, &["main"]].concat());
        let said = (answer.notes + &answer.out).replace("\\\"", "\"");
        assert!(!answer.is_success, "{command:?}");
        assert!(said.contains("There is \"origin/main\""), "{command:?}: {said}");
        let answer = clone.codemap(&[command, &["nope"]].concat());
        assert!(!(answer.notes + &answer.out).contains("There is"), "{command:?}");
    }
}

/// On the main branch, `--base main` compares a commit with itself.
#[test]
fn a_gate_without_a_change_says_so() {
    let gates = r#"{ "gates": [{ "name": "unused", "level": "error", "recipe": "unimported-exports", "max": 0, "scope": "introduced" }] }"#;
    let project = Project::new(&[(".codemap/config.json", gates), ("x.ts", "")]);
    project.write(&[("unused.ts", "export const unused = 1;\n")]);
    project.commit();
    let said = "has nothing that the merge base";
    let on_main = project.codemap(&["gate", "--base", "main"]);
    assert!(on_main.is_success && on_main.notes.contains(said), "{}", on_main.notes);
    let one_back = project.codemap(&["gate", "--base", "HEAD~1"]);
    assert!(!one_back.is_success && !one_back.notes.contains(said), "{}", one_back.notes);
    project.write(&[("more.ts", "export const more = 1;\n")]);
    let edited = project.codemap(&["gate", "--base", "main"]);
    assert!(!edited.is_success && !edited.notes.contains(said), "{}", edited.notes);
}

/// Nobody knows which file such an import takes, so the list can't be complete.
#[test]
fn a_file_loaded_by_a_name_put_together_leaves_the_answer_open() {
    let project = Project::new(&[
        ("pages/a.ts", "import \"../deep\";\nexport const a = 1;\n"),
        ("pages/gone.ts", "export const gone = 1;\n"),
        ("deep.ts", "export {};\n"),
        ("other.ts", "export const other = 1;\n"),
        ("load.ts", "export const load = (name: string) => import(`./pages/${name}.ts`);\n"),
        ("load.test.ts", "import { load } from \"./load\";\nit(\"loads\", () => load(\"a\"));\n"),
    ]);
    fs::remove_file(project.root.join("pages/gone.ts")).unwrap();
    for is_indexed in [false, true] {
        if is_indexed {
            assert!(project.codemap(&["--full"]).is_success);
        }
        let end = |path: &str| {
            let answer = project.codemap(&["affected", path, "--json", "--with-summary"]);
            let is_open = answer.out.contains(r#""terminated_by":"unresolved""#);
            assert_eq!(answer.notes.contains("`load.ts:1`"), is_open, "{path}: {}", answer.notes);
            is_open
        };
        assert!(end("pages/a.ts") && end("deep.ts") && end("pages/gone.ts"));
        assert!(!end("other.ts") && !end("load.ts"));
    }
}

/// Whoever reads the output of Git has to know what people set for themselves.
#[test]
fn settings_of_git_change_no_answer() {
    let project = Project::new(&[
        ("x.ts", "export const x = 1;\n"),
        ("x.test.ts", TEST),
        ("old.ts", "1;\n2;\n"),
    ]);
    project.write(&[("x.ts", "export const x = 2;\n"), ("new.ts", "export const n = 1;\n")]);
    project.git(&["mv", "old.ts", "moved.ts"]);
    let since = ["query", "--json", "--changed-since", "HEAD", "SELECT path FROM files ORDER BY 1"];
    let ask = || {
        [&["changes", "--json"][..], &["affected", "--json"], &since]
            .map(|args| project.codemap(args).out)
    };
    let plain = ask();
    assert!(plain[0].contains("moved.ts") && plain[1].contains("x.test.ts"), "{plain:?}");
    for (setting, value) in [
        ("color.ui", "always"),
        ("diff.noprefix", "true"),
        ("diff.external", "false"),
        ("diff.renames", "false"),
        ("status.renames", "false"),
        ("status.showUntrackedFiles", "no"),
        ("status.short", "true"),
        ("status.branch", "true"),
        ("core.quotePath", "false"),
        ("diff.relative", "true"),
        ("column.ui", "always"),
    ] {
        project.git(&["config", setting, value]);
        assert_eq!(ask(), plain, "{setting}={value}");
        project.git(&["config", "--unset", setting]);
    }
}

#[test]
fn only_what_differs_in_the_end_is_a_change() {
    let project = Project::new(&[
        ("x.ts", "export const x = 1;\n"),
        ("x.test.ts", TEST),
        ("y.ts", "export const y = 1;\n"),
        ("y.test.ts", "import { y } from \"./y\";\nit(\"y\", () => y);\n"),
    ]);
    project.git(&["checkout", "-q", "-b", "feature"]);
    project.write(&[("x.ts", "export const x = 2;\n")]);
    project.commit();
    project.write(&[("x.ts", "export const x = 1;\n")]);
    project.commit();
    // Meanwhile, others go on with the main branch.
    project.git(&["checkout", "-q", "main"]);
    project.write(&[("y.ts", "export const y = 2;\n")]);
    project.commit();
    project.git(&["checkout", "-q", "feature"]);
    assert_eq!(project.affected(&["--changed-since", "main"]), NOTHING);
    assert!(project.codemap(&["changes", "--base", "main"]).out.contains("No file differs."));
}

#[test]
fn a_file_that_moved_away_and_is_only_staged_has_its_old_importers() {
    let project = Project::new(&[("lib/x.ts", "export const x = 1;\n"), ("lib/x.test.ts", TEST)]);
    fs::create_dir(project.root.join("other")).unwrap();
    project.git(&["mv", "lib/x.ts", "other/x.ts"]);
    assert_eq!(project.affected(&[]), ["lib/x.test.ts"]);
}

#[test]
fn what_comes_out_of_a_place_that_is_left_out_is_new() {
    let settings = r#"{
        "excludeDirNames": ["generated"],
        "gates": [{ "name": "unused", "level": "error", "recipe": "unimported-exports", "max": 0, "scope": "introduced" }]
    }"#;
    let project = Project::new(&[
        (".codemap/config.json", settings),
        ("generated/x.ts", "export const x = 1;\nexport const y = 2;\n"),
    ]);
    project.git(&["mv", "generated/x.ts", "x.ts"]);
    let answer = project.codemap(&["gate", "--base", "HEAD"]);
    assert!(!answer.is_success && answer.out.contains("2 found"), "{}{}", answer.out, answer.notes);
}

/// A full disk cuts a file off, a computer that stops can leave zeros in it.
#[test]
fn a_damaged_index_of_a_base_is_made_again() {
    let gates = r#"{ "gates": [{ "name": "unused", "level": "note", "recipe": "unimported-exports", "max": 0, "scope": "introduced" }] }"#;
    let many =
        (0..400).map(|n| format!("export function f{n}() {{}}\n")).collect::<Vec<_>>().concat();
    let project = Project::new(&[(".codemap/config.json", gates), ("x.ts", &many)]);
    project.write(&[("x.ts", &format!("{many}export const more = 1;\n"))]);
    let base = || {
        let mut entries = fs::read_dir(project.root.join(".codemap/audit-cache")).unwrap();
        entries.next().unwrap().unwrap().path().join("index.db")
    };
    for command in [&["changes", "--json"][..], &["gate", "--base", "HEAD", "--json"]] {
        let sound = project.codemap(command);
        assert!(sound.is_success, "{}", sound.notes);
        let whole = fs::read(base()).unwrap();
        for damaged in [&whole[..whole.len() / 2], b"This is no database, and never was one.", b""]
        {
            fs::write(base(), damaged).unwrap();
            let again = project.codemap(command);
            assert!(again.is_success, "{} bytes: {}", damaged.len(), again.notes);
            assert_eq!((again.out, again.notes), (sound.out.clone(), String::new()));
        }
        // SQLite only meets this when it gets there.
        let mut holed = fs::read(base()).unwrap();
        let start = holed.len() / 4;
        holed[start..].fill(0);
        fs::write(base(), holed).unwrap();
        project.codemap(command);
        let again = project.codemap(command);
        assert_eq!((again.out, again.notes), (sound.out, String::new()), "with a hole");
    }
}

mod loaded_by_pattern {
    use super::*;

    const PAGE: &str = "import \"../deep\";\nexport const page = 1;\n";
    const LOAD_TEST: &str = "import { pages } from \"./load\";\nit(\"loads\", () => pages);\n";

    fn project(load: &str) -> Project {
        Project::new(&[
            ("package.json", "{}"),
            ("deep.ts", "export {};\n"),
            ("other.ts", "export const other = 1;\n"),
            ("pages/a.ts", PAGE),
            ("pages/skipped.ts", "export {};\n"),
            ("pages/post.md", "# Post\n"),
            ("pages/below/a.ts", "export {};\n"),
            ("load.ts", load),
            ("load.test.ts", LOAD_TEST),
        ])
    }

    #[test]
    fn its_files_are_imported_like_any_others() {
        let project = project(
            "const EXCEPT = \"!./pages/skipped.ts\";\nexport const pages = import.meta.glob([\"./pages/*.{ts,md}\", EXCEPT]);\n",
        );
        project.write(&[("pages/gone.ts", "export {};\n")]);
        project.commit();
        fs::remove_file(project.root.join("pages/gone.ts")).unwrap();
        for is_indexed in [false, true] {
            if is_indexed {
                assert!(project.codemap(&["--full"]).is_success);
            }
            for path in ["pages/a.ts", "deep.ts", "pages/post.md", "pages/gone.ts"] {
                assert_eq!(project.affected(&[path]), ["load.test.ts"], "{path}, {is_indexed}");
            }
            for path in ["pages/skipped.ts", "other.ts", "pages/below/a.ts"] {
                assert_eq!(project.affected(&[path]), NOTHING, "{path}, {is_indexed}");
            }
        }
        project.commit();
        // The file with the pattern stays as it is.
        project.write(&[("pages/new.ts", "export {};\n")]);
        assert_eq!(project.affected(&[]), ["load.test.ts"]);
        assert!(project.codemap(&[]).is_success);
        assert_eq!(project.affected(&["pages/new.ts"]), ["load.test.ts"]);

        let importers = project.codemap(&["impact", "pages/new.ts", "--direction", "up"]);
        assert!(
            importers.out.contains("load.ts") && importers.out.contains("load.test.ts"),
            "{}",
            importers.out
        );
        let imported = project.codemap(&["impact", "load.ts", "--direction", "down"]);
        assert!(imported.out.contains("a.ts, new.ts, post.md"), "{}", imported.out);
        assert!(!imported.out.contains("skipped"), "{}", imported.out);

        project.git(&["add", "-A"]);
        project.write(&[("pages/a.ts", "import \"../deep\";\nexport const page = 2;\n")]);
        let changes = project.codemap(&["changes"]).out;
        assert!(changes.contains("load.test.ts"), "{changes}");
    }

    #[test]
    fn webpack_says_it_with_a_folder_and_names() {
        let project =
            project("export const pages = require.context(\"./pages\", true, /\\/a\\.ts$/);\n");
        for path in ["pages/a.ts", "pages/below/a.ts", "deep.ts"] {
            assert_eq!(project.affected(&[path]), ["load.test.ts"], "{path}");
        }
        assert_eq!(project.affected(&["pages/skipped.ts"]), NOTHING);
    }

    #[test]
    fn a_pattern_can_count_from_the_package() {
        for pattern in ["/pages/*.ts", "@/pages/*.ts"] {
            let project = project("");
            project.write(&[
                ("app/package.json", "{}"),
                (
                    "app/src/load.ts",
                    &format!("export const pages = import.meta.glob({pattern:?});\n"),
                ),
                ("app/src/load.test.ts", LOAD_TEST),
                ("app/pages/b.ts", "export {};\n"),
                ("app/src/pages/c.ts", "export {};\n"),
            ]);
            let meant =
                if pattern.starts_with('/') { "app/pages/b.ts" } else { "app/src/pages/c.ts" };
            assert_eq!(project.affected(&[meant]), ["app/src/load.test.ts"], "{pattern}");
            assert_eq!(project.affected(&["pages/a.ts"]), NOTHING, "{pattern}");
        }
    }

    #[test]
    fn a_base_moves_the_start_of_a_pattern() {
        for (pattern, base) in
            [("./*.ts", "./pages"), ("./*.ts", "pages/"), ("../pages/*.ts", "/x")]
        {
            let project = project(&format!(
                "export const pages = import.meta.glob({pattern:?}, {{ base: {base:?} }});\n"
            ));
            assert_eq!(project.affected(&["pages/a.ts"]), ["load.test.ts"], "{pattern}, {base}");
            assert_eq!(project.affected(&["other.ts"]), NOTHING, "{pattern}, {base}");
        }
    }

    #[test]
    fn one_that_is_put_together_leaves_the_answer_open() {
        let project = project(
            "export const pages = (kind: string) => import.meta.glob([`./pages/${kind}/*.ts`]);\n",
        );
        project.write(&[("pages/one/b.ts", "export {};\n")]);
        for (path, is_open) in [("pages/one/b.ts", true), ("other.ts", false)] {
            let answer = project.codemap(&["affected", path, "--json", "--with-summary"]);
            assert_eq!(answer.out.contains(r#""terminated_by":"unresolved""#), is_open, "{path}");
            assert_eq!(answer.notes.contains("`load.ts:1`"), is_open, "{path}: {}", answer.notes);
        }
    }

    #[test]
    fn where_an_alias_with_a_name_leads_is_a_guess() {
        for (pattern, takes_others) in [("@pages/*.ts", false), ("#views/*", true)] {
            let project =
                project(&format!("export const pages = import.meta.glob({pattern:?});\n"));
            // An alias of another package says nothing about these files.
            project.write(&[
                ("ui/package.json", "{}"),
                ("ui/load.ts", "import.meta.glob(\"#views/*\");\n"),
            ]);
            for (path, is_open) in [("pages/a.ts", true), ("other.ts", takes_others)] {
                let answer = project.codemap(&["affected", path, "--json", "--with-summary"]);
                assert!(
                    answer.out.contains(r#""matches":[]"#),
                    "{pattern}, {path}: {}",
                    answer.out
                );
                let end = if is_open { "unresolved" } else { "exhausted" };
                assert!(answer.out.contains(end), "{pattern}, {path}: {}", answer.out);
                assert_eq!(answer.notes.contains("`load.ts:1`"), is_open, "{pattern}, {path}");
            }
        }
    }

    #[test]
    fn a_component_can_have_one() {
        let project = project("");
        project.write(&[
            (
                "List.vue",
                "<script setup>\nconst pages = import.meta.glob(\"./pages/*.ts\")\n</script>\n",
            ),
            ("List.test.ts", "import List from \"./List.vue\";\nit(\"lists\", () => List);\n"),
        ]);
        assert_eq!(project.affected(&["pages/a.ts"]), ["List.test.ts"]);
    }
}
