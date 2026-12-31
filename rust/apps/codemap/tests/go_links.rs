//! Who uses what in Go: the cases that a project meets every day.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use project::codemap;
use serde_json::Value;
use tempfile::TempDir;

/// A module `example.com/app` with these files, and an index of them.
fn project(files: &[(&str, &str)]) -> (TempDir, PathBuf) {
    let (folder, root) = project::make(false);
    let module = ("go.mod", "module example.com/app\n");
    for (path, text) in std::iter::once(&module).chain(files) {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }
    let run = codemap(&root, &["--full"]);
    assert_eq!(run.code, Some(0), "{}", run.err);
    (folder, root)
}

fn ask(root: &Path, question: &str) -> Value {
    let answer = codemap(root, &question.split(' ').collect::<Vec<_>>());
    serde_json::from_str(&answer.out).unwrap_or_else(|_| panic!("{}{}", answer.out, answer.err))
}

/// Each call of a file with the function that it leads to: `s.Save store/store.go:5`.
/// Without one, with what codemap knows instead.
fn calls(root: &Path, file: &str) -> Vec<String> {
    let sql = format!(
        "SELECT c.callee_name || ' ' || coalesce(s.file_path || ':' || s.line_start, c.callee_resolution_kind, 'unknown') AS found
         FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
         WHERE c.file_path = '{file}' ORDER BY c.line_start, c.column_start"
    );
    let answer = codemap(root, &["query", "--json", &sql]);
    let rows: Value = serde_json::from_str(&answer.out).unwrap();
    let found = rows.as_array().unwrap().iter();
    found.map(|row| row["found"].as_str().unwrap().to_owned()).collect()
}

const STORE: (&str, &str) = (
    "store/store.go",
    "package store

type Store struct{ log Log }

func New() (*Store, error) { return &Store{}, nil }

func (s *Store) Save() error { return helper() }

type Saver interface{ Save() error }
",
);

/// One package is one unit, however many files it has.
#[test]
fn functions_lead_to_their_file() {
    let (_folder, root) = project(&[
        STORE,
        (
            "store/helper.go",
            "package store\n\ntype Log struct{}\n\nfunc (l Log) Print() {}\n\nfunc helper() error { return nil }\n",
        ),
        (
            "main.go",
            "package main\n\nimport (\n\t\"net/http\"\n\n\tdb \"example.com/app/store\"\n)\n\nfunc main() {\n\ts, err := db.New()\n\ts.Save()\n\terr.Error()\n\tresp, _ := http.Get(\"x\")\n\tresp.Body.Close()\n\tprintln(len(\"x\"))\n}\n",
        ),
    ]);
    assert_eq!(calls(&root, "store/store.go"), ["helper store/helper.go:7"]);
    assert_eq!(
        calls(&root, "main.go"),
        [
            "db.New store/store.go:5",
            "s.Save store/store.go:7",
            "err.Error library",
            "http.Get library",
            "resp.Body.Close library",
            "println global",
            "len global",
        ]
    );
}

/// `s.repo.Save()`: the type of the field says whose method it is.
#[test]
fn a_field_leads_to_the_method_of_its_type() {
    let (_folder, root) = project(&[
        STORE,
        (
            "store/helper.go",
            "package store\n\ntype Log struct{}\n\nfunc helper() error { return nil }\n",
        ),
        (
            "api/server.go",
            "package api\n\nimport \"example.com/app/store\"\n\ntype Server struct {\n\trepo *store.Store\n\tany  store.Saver\n}\n",
        ),
        (
            "api/serve.go",
            "package api\n\nfunc (s *Server) Run() {\n\ts.repo.Save()\n\ts.any.Save()\n}\n\nfunc other(s any) { s.Save() }\n",
        ),
    ]);
    assert_eq!(
        calls(&root, "api/serve.go"),
        ["s.repo.Save store/store.go:7", "s.any.Save store/store.go:9", "s.Save unknown"]
    );
    // The type that fits the interface may be the one behind `s.any`.
    let found = ask(&root, "impact Store.Save --direction up --depth 1 --json");
    let matches = found["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 1, "{found:#}");
    assert_eq!(matches[0]["name"], "Run");
    assert_eq!(found["possible_calls"]["places"][0]["caller_name"], "other", "{found:#}");
    let fitting = ask(&root, "impact Saver --json");
    assert_eq!(fitting["matches"][0]["name"], "Store", "{fitting:#}");
    assert_eq!(fitting["matches"][0]["edge"], "implemented_by");
}

#[test]
fn a_type_fits_an_interface_by_its_signatures() {
    let (_folder, root) = project(&[
        (
            "job/job.go",
            "package job\n\nimport \"context\"\n\ntype Job interface {\n\tRun(ctx context.Context, names ...string) (n int, err error)\n\tio\n}\n\ntype io interface{ Close() }\n",
        ),
        (
            "work/work.go",
            "package work\n\nimport std \"context\"\n\ntype Base struct{}\n\nfunc (Base) Close() {}\n\ntype Good struct{ Base }\n\nfunc (g *Good) Run(c std.Context, all ...string) (int, error) { return 0, nil }\n\ntype List struct{ Base }\n\nfunc (l List) Run(c std.Context, all []string) (int, error) { return 0, nil }\n\ntype Hidden struct {\n\tBase\n\tClose int\n}\n\nfunc (h Hidden) Run(c std.Context, all ...string) (int, error) { return 0, nil }\n",
        ),
    ]);
    let found = ask(&root, "impact Job --in job/job.go --json");
    let names: Vec<_> =
        found["matches"].as_array().unwrap().iter().map(|one| &one["name"]).collect();
    assert_eq!(names, ["Good"], "{found:#}");
}

/// `handle("/", h.list)` and `RunE: run` are uses, although nobody calls there.
#[test]
fn a_function_can_be_a_value() {
    let (_folder, root) = project(&[(
        "web/web.go",
        "package web\n\nimport \"net/http\"\n\ntype H struct{}\n\nfunc (h *H) list(w http.ResponseWriter, r *http.Request) {}\n\nfunc run() {}\n\ntype cmd struct{ Run func() }\n\nfunc Routes(h *H) {\n\thttp.HandleFunc(\"/\", h.list)\n\t_ = cmd{Run: run}\n}\n\nfunc unused() {}\n",
    )]);
    for (name, line) in [("H.list", 14), ("run", 15)] {
        let found = ask(&root, &format!("impact {name} --json"));
        assert_eq!(found["matches"][0]["edge"], "used_by", "{found:#}");
        assert_eq!(found["matches"][0]["line_start"], line, "{found:#}");
    }
    let unused = ask(&root, "query --json --recipe exported-functions-without-callers");
    assert_eq!(unused.as_array().unwrap().len(), 1, "{unused:#}");
    assert_eq!(unused[0]["name"], "unused");
}

/// `(*testing.T).Run` isn't the `Run` of the project, and a variable hides a function.
#[test]
fn a_name_alone_is_no_link() {
    let (_folder, root) = project(&[
        (
            "app/app.go",
            "package app\n\ntype App struct{}\n\nfunc (a *App) Run() {}\n\nfunc run() {}\n",
        ),
        (
            "app/app_test.go",
            "package app\n\nimport \"testing\"\n\nfunc TestApp(t *testing.T) {\n\tt.Run(\"x\", func(t *testing.T) {})\n\trun := func() {}\n\trun()\n}\n",
        ),
    ]);
    let found = ask(&root, "impact App.Run --json");
    assert_eq!(found["matches"].as_array().unwrap().len(), 0, "{found:#}");
    assert!(
        found.get("possible_calls").is_none() && found.get("not_checked").is_none(),
        "{found:#}"
    );
    assert_eq!(calls(&root, "app/app_test.go"), ["t.Run library", "run app/app_test.go:7"]);
}

/// Go calls these, or a package that knows an interface with them.
#[test]
fn a_method_for_others_says_so() {
    let (_folder, root) = project(&[(
        "level/level.go",
        "package level\n\ntype Level int\n\nfunc (l Level) String() string { return \"\" }\n",
    )]);
    let found = codemap(&root, &["impact", "Level.String"]).out;
    assert!(found.contains("`String` is also a method of `fmt.Stringer`"), "{found}");
}

#[test]
fn types_with_other_names_and_parts() {
    let (_folder, root) = project(&[(
        "a/a.go",
        "package a

type Item struct{}

func (i *Item) Do() {}

type All []Item

func (a All) Do() {}

type Same = Item

type Outer struct{ *Item }

const (
	First Level = iota
	Second
)

type Level int

func (l Level) Do() {}

func Make[T any]() *Box[T] { return nil }

type Box[T any] struct{}

func (b *Box[T]) Do() {}

func use(all All, same *Same, outer Outer, byName map[string]*Item) {
	all.Do()
	all[0].Do()
	same.Do()
	outer.Do()
	Second.Do()
	Make[int]().Do()
	for _, one := range byName {
		one.Do()
	}
	for _, test := range []struct {
		name string
		item *Item
	}{{\"x\", nil}} {
		test.item.Do()
	}
	make := func() (*Item, error) { return nil, nil }
	made, _ := make()
	made.Do()
}
",
    )]);
    let lines = [
        "all.Do a/a.go:9",
        "*.Do a/a.go:5",
        "same.Do a/a.go:5",
        "outer.Do a/a.go:5",
        "Second.Do a/a.go:22",
        "Make a/a.go:24",
        "Make().Do a/a.go:28",
        "one.Do a/a.go:5",
        "test.item.Do a/a.go:5",
        "make a/a.go:46",
        "made.Do a/a.go:5",
    ];
    assert_eq!(calls(&root, "a/a.go"), lines);
}

/// The name of a package stands in its first line, not in its path. Tests of a package
/// can hand things to those beside it, and nobody else sees them.
#[test]
fn packages_have_names_of_their_own() {
    let (_folder, root) = project(&[
        ("store/v2/store.go", "package store\n\nfunc New() {}\n"),
        ("store/v2/export_test.go", "package store\n\nfunc ForTests() {}\n\nfunc New2() {}\n"),
        (
            "store/v2/store_test.go",
            "package store_test\n\nimport \"example.com/app/store/v2\"\n\nfunc use() {\n\tstore.New()\n\tstore.ForTests()\n}\n",
        ),
        (
            "main.go",
            "package main\n\nimport (\n\t\"example.com/app/store/v2\"\n\tfar \"example.org/app/store/v2\"\n)\n\nfunc main() {\n\tstore.New()\n\tstore.New2()\n\tfar.New()\n}\n",
        ),
    ]);
    assert_eq!(
        calls(&root, "store/v2/store_test.go"),
        ["store.New store/v2/store.go:3", "store.ForTests store/v2/export_test.go:3"]
    );
    assert_eq!(
        calls(&root, "main.go"),
        ["store.New store/v2/store.go:3", "store.New2 unresolved", "far.New library"]
    );
}

/// A function for each system: a call means both, and neither is unused.
#[test]
fn a_function_for_each_system() {
    let (_folder, root) = project(&[
        ("run_unix.go", "//go:build unix\n\npackage main\n\nfunc open() {}\n"),
        ("run_windows.go", "package main\n\nfunc open() {}\n"),
        ("main.go", "package main\n\nfunc init() {}\n\nfunc init() {}\n\nfunc main() { open() }\n"),
    ]);
    let unused = ask(&root, "query --json --recipe exported-functions-without-callers");
    assert_eq!(unused.as_array().unwrap().len(), 0, "{unused:#}");
    for file in ["run_unix.go", "run_windows.go"] {
        let found = ask(&root, &format!("impact open --in {file} --json"));
        assert_eq!(found["matches"][0]["name"], "main", "{file}: {found:#}");
        let note = found["note"].as_str().unwrap();
        assert!(note.contains("`open` also stands in run_"), "{file}: {found:#}");
    }
}

/// Those in the package have no import, and use it all the same.
#[test]
fn the_users_of_a_file() {
    let (_folder, root) = project(&[
        STORE,
        ("store/helper.go", "package store\n\nfunc helper() error { return nil }\n"),
        ("store/all.go", "package store\n\nvar all []*Store\n"),
        (
            "main.go",
            "package main\n\nimport \"example.com/app/store\"\n\nfunc main() { store.New() }\n",
        ),
    ]);
    let found =
        ask(&root, "query --json --recipe importers-of-file --params target=store/store.go");
    let found: Vec<_> = found
        .as_array()
        .unwrap()
        .iter()
        .map(|one| {
            format!("{} {} {}", one["file_path"], one["kind"], one["names"]).replace('"', "")
        })
        .collect();
    assert_eq!(found, ["main.go import New", "store/all.go package Store"]);
}

/// Go builds and tests a package as a whole.
#[test]
fn a_change_concerns_the_tests_of_the_package() {
    let (_folder, root) = project(&[
        STORE,
        ("store/other.go", "package store\n\nfunc other() {}\n"),
        (
            "store/other_test.go",
            "package store\n\nimport \"testing\"\n\nfunc TestOther(t *testing.T) { other() }\n",
        ),
        (
            "api/api.go",
            "package api\n\nimport \"example.com/app/store\"\n\nfunc Get() { store.New() }\n",
        ),
        (
            "api/api_test.go",
            "package api_test\n\nimport \"testing\"\n\nfunc TestNothing(t *testing.T) {}\n",
        ),
        ("far/far.go", "package far\n"),
        ("far/far_test.go", "package far\n\nimport \"testing\"\n\nfunc TestFar(t *testing.T) {}\n"),
    ]);
    for (file, expected) in [
        ("store/store.go", &["api/api_test.go", "store/other_test.go"][..]),
        ("store/other_test.go", &["store/other_test.go"]),
        ("far/far.go", &["far/far_test.go"]),
    ] {
        let found = ask(&root, &format!("affected {file} --json"));
        let mut found: Vec<_> = found
            .as_array()
            .unwrap()
            .iter()
            .map(|one| one["test_path"].as_str().unwrap())
            .collect();
        found.sort_unstable();
        assert_eq!(found, expected, "{file}");
    }
}

/// `//go:embed` puts files into the program, whole folders too.
#[test]
fn a_file_uses_what_it_embeds() {
    let test = "package pages\n\nimport \"testing\"\n\nfunc TestPages(t *testing.T) { Show() }\n";
    let (_folder, root) = project(&[
        (
            "pages/pages.go",
            "package pages\n\nimport \"embed\"\n\n//go:embed all:texts *.tpl \"a file.sql\"\nvar all embed.FS\n\nfunc Show() { all.Open(\"x\") }\n",
        ),
        ("pages/pages_test.go", test),
        ("pages/texts/deep/one.txt", "x"),
        ("pages/two.tpl", "x"),
        ("pages/a file.sql", "x"),
        ("pages/not.txt", "x"),
    ]);
    for (file, is_used) in [
        ("pages/texts/deep/one.txt", true),
        ("pages/two.tpl", true),
        ("pages/a file.sql", true),
        ("pages/not.txt", false),
    ] {
        let found = codemap(&root, &["affected", file, "--json"]).out;
        assert_eq!(found.contains("pages/pages_test.go"), is_used, "{file}: {found}");
    }
    let used = codemap(&root, &["impact", "pages/two.tpl", "--json"]).out;
    assert!(used.contains("pages/pages.go"), "{used}");
}

/// A template and `reflect` find a method by its name, and only a text has it.
#[test]
fn a_method_that_only_a_text_names() {
    let (_folder, root) = project(&[
        (
            "page/page.go",
            "package page\n\ntype Page struct{}\n\nfunc (Page) Title() string { return \"\" }\n\nfunc (Page) Body() string { return \"\" }\n\nfunc (Page) Hidden() {}\n\nfunc (Page) Alone() {}\n\nconst text = `<h1>\n{{if .Title}}x{{end}}`\n",
        ),
        (
            "page/call.go",
            "package page\n\nimport \"reflect\"\n\nfunc call(p Page) { reflect.ValueOf(p).MethodByName(\"Hidden\").Call(nil) }\n",
        ),
        ("page/body.tpl", "Alone\n{{range .Pages}}{{$.Page.Body | html}}{{end}} Alone\n"),
    ]);
    for (name, place) in
        [("Title", "page/page.go:14"), ("Hidden", "page/call.go:5"), ("Body", "page/body.tpl:2")]
    {
        let found = ask(&root, &format!("impact Page.{name} --json"));
        let same_name = &found["not_checked"]["same_name"][0];
        assert_eq!(same_name["places"], serde_json::json!([place]), "{found:#}");
        let answer = found["answer"].as_str().unwrap();
        assert!(!answer.contains("knows of no place"), "{answer}");
    }
    let alone = ask(&root, "impact Page.Alone --json");
    assert!(alone.get("not_checked").is_none(), "{alone:#}");
}

/// Nobody uses a name of it, but it runs wherever the package is loaded.
#[test]
fn a_file_with_only_init_concerns_who_loads_the_package() {
    let test = |package: &str, import: &str| {
        format!(
            "package {package}\n\nimport (\n\t\"testing\"\n\t{import}\n)\n\nfunc TestIt(t *testing.T) {{}}\n"
        )
    };
    let (_folder, root) = project(&[
        ("db/register.go", "package db\n\nfunc init() {}\n"),
        ("db/open.go", "package db\n\nfunc Open() {}\n"),
        ("only/init.go", "package only\n\nfunc init() {}\n"),
        (
            "use/use.go",
            "package use\n\nimport \"example.com/app/db\"\n\nfunc Use() { db.Open() }\n",
        ),
        ("use/use_test.go", &test("use", "_ \"example.com/app/only\"")),
    ]);
    for file in ["db/register.go", "only/init.go"] {
        let found = codemap(&root, &["affected", file, "--json"]).out;
        assert!(found.contains("use/use_test.go"), "{file}: {found}");
    }
    let found = codemap(&root, &["affected", "go.mod"]);
    let said = format!("{}{}", found.out, found.err);
    assert!(said.contains("can't tell which tests concern `go.mod`"), "{said}");
}

/// `close(done)` is Go's own function, not the method `close` of a type.
#[test]
fn a_function_of_go_is_no_method() {
    let (_folder, root) = project(&[(
        "box/box.go",
        "package box\n\ntype Box struct{}\n\nfunc (b *Box) close() {}\n\nfunc stop(done chan int, any interface{ close() }) {\n\tclose(done)\n}\n\nfunc end(b *Box) { b.close() }\n",
    )]);
    let found = ask(&root, "impact Box.close --direction up --json");
    let names: Vec<_> =
        found["matches"].as_array().unwrap().iter().map(|one| &one["name"]).collect();
    assert_eq!(names, ["end"], "{found:#}");
    assert!(found.get("possible_calls").is_none(), "{found:#}");
}

/// `import . "example.com/app/help"`: its names stand in the file as if they were its own.
/// That is how tests from outside of a package are often written.
#[test]
fn a_dot_import_brings_the_names_of_a_package() {
    let (_folder, root) = project(&[
        (
            "help/help.go",
            "package help\n\ntype Box struct{ In Inner }\n\ntype Inner struct{}\n\nfunc (Inner) Do() {}\n\nfunc (b *Box) Save() {}\n\nfunc Make() (*Box, error) { return nil, nil }\n\nfunc Help() {}\n\nvar Shared = &Box{}\n\nfunc Alone() {}\n\nfunc hidden() {}\n",
        ),
        ("help/more.go", "package help\n\ntype Doer interface{ Do() }\n"),
        ("help/export_test.go", "package help\n\nfunc ForTests() {}\n"),
        (
            "help/help_test.go",
            "package help_test\n\nimport (\n\t\"testing\"\n\n\t. \"example.com/app/help\"\n\t. \"example.org/far\"\n)\n\ntype outer struct{ Box }\n\nfunc own() {}\n\nfunc TestHelp(t *testing.T) {\n\tHelp()\n\tForTests()\n\tbox, _ := Make()\n\tbox.Save()\n\tbox.In.Do()\n\tShared.Save()\n\tvar one Box\n\tone.Save()\n\touter{}.Save()\n\town()\n\tExpect(1).To(2)\n\thidden()\n}\n",
        ),
    ]);
    assert_eq!(
        calls(&root, "help/help_test.go"),
        [
            "Help help/help.go:13",
            "ForTests help/export_test.go:3",
            "Make help/help.go:11",
            "box.Save help/help.go:9",
            "box.In.Do help/help.go:7",
            "Shared.Save help/help.go:9",
            "one.Save help/help.go:9",
            "*.Save help/help.go:9",
            "own help/help_test.go:12",
            "Expect library",
            "Expect().To library",
            "hidden unresolved",
        ]
    );
    let found = ask(&root, "query --json --recipe importers-of-file --params target=help/help.go");
    assert_eq!(found[0]["file_path"], "help/help_test.go", "{found:#}");
    assert_eq!(found[0]["names"], "Box,Help,Make,Shared", "{found:#}");
    let affected = codemap(&root, &["affected", "help/more.go", "--json"]).out;
    assert!(affected.contains("help/help_test.go"), "{affected}");
}

/// A list can't say `no` where `impact` still knows a place with the name.
#[test]
fn a_name_that_leads_nowhere_makes_a_list_unsure() {
    let (_folder, root) = project(&[
        ("internal/a/a.go", "package a\n\nfunc Lost() {}\n\nfunc Gone() {}\n"),
        ("b/b.go", "package b\n\nfunc Use() { Lost() }\n"),
    ]);
    let list = "query --json --recipe exported-functions-without-callers";
    let sure = ask(&root, list);
    let names: Vec<_> = sure.as_array().unwrap().iter().map(|one| &one["name"]).collect();
    assert_eq!(names, ["Gone"], "{sure:#}");
    let all = ask(&root, &format!("{list} --params include_uncertain=1,file_path=internal/a/a.go"));
    let lost = all.as_array().unwrap().iter().find(|one| one["name"] == "Lost").unwrap();
    assert_eq!((&lost["used"], &lost["seen_at"]), (&"possibly".into(), &"b/b.go:3".into()));
}

/// Go reads the file behind a link in the package where the link is. So what stands
/// beside the link may have a use, and what is in the file, too.
#[cfg(unix)]
#[test]
fn a_link_makes_a_list_unsure() {
    let (_folder, root) = project(&[
        ("client/main_test.go", "package client\n\nfunc endpoints() {}\n"),
        (
            "tests/kv/example_test.go",
            "package client\n\nfunc ExampleKv() { endpoints() }\n\nfunc help() {}\n",
        ),
        ("tests/kv/other.go", "package client\n\nfunc endpoints() {}\n\nfunc other() {}\n"),
        ("lib/v2/lib.go", "package lib\n\nfunc open() {}\n"),
    ]);
    std::os::unix::fs::symlink("../tests/kv/example_test.go", root.join("client/example_test.go"))
        .unwrap();
    std::os::unix::fs::symlink("v2", root.join("lib/latest")).unwrap();
    for args in [["init", "-q"], ["add", "-A"]] {
        assert!(Command::new("git").args(args).current_dir(&root).status().unwrap().success());
    }
    let list =
        "query --json --recipe exported-functions-without-callers --params include_uncertain=1";
    let all = ask(&root, list);
    let text = |row: &Value, column: &str| row[column].as_str().unwrap_or("-").to_owned();
    let mut rows: Vec<String> = all
        .as_array()
        .unwrap()
        .iter()
        .map(|row| ["name", "used", "why", "seen_at"].map(|column| text(row, column)).join(" "))
        .collect();
    rows.sort();
    let expected = [
        "endpoints possibly behind_link client/example_test.go",
        "help possibly behind_link client/example_test.go",
        "open possibly behind_link lib/latest",
        "other no no_use_found -",
    ];
    assert_eq!(rows, expected);
    let impact = ask(&root, "impact help --json");
    let note = impact["note"].as_str().unwrap();
    assert!(note.contains("through the symbolic link client/example_test.go"), "{impact:#}");
}

/// What the list and `impact` say about a function: `possibly called_by_other_code a.s:3`,
/// and whether `impact` is as sure that nobody calls it as the list is.
fn doubt(root: &Path, file: &str, name: &str) -> String {
    let list = "query --json --recipe exported-functions-without-callers --params";
    let all = ask(root, &format!("{list} include_uncertain=1,file_path={file}"));
    let row = all.as_array().unwrap().iter().find(|row| row["name"] == name);
    let impact = ask(root, &format!("impact {name} --in {file} --json"));
    let is_certain = impact["answer"].as_str().unwrap().contains("knows of no place");
    let Some(row) = row else { return format!("not listed, certain: {is_certain}") };
    assert_eq!(row["used"] == "no", is_certain, "{name}: {row:#}{impact:#}");
    let columns = ["used", "why", "seen_at"].map(|column| row[column].as_str().unwrap_or("-"));
    columns.join(" ")
}

/// C, WebAssembly, assembly and the linker know a function by a name in a comment or in
/// a file that codemap doesn't read for the index.
#[test]
fn code_that_is_no_go_can_call_a_function() {
    let (_folder, root) = project(&[
        (
            "main.go",
            "package main\n\nimport \"C\"\n\n//export goSide\nfunc goSide() {}\n\n// adds them.\n//\n//go:wasmexport add_all\nfunc addAll() {}\n\nfunc unused() {}\n\nfunc main() {}\n",
        ),
        (
            "internal/a/a.go",
            "package a\n\nfunc secret() {}\n\nfunc fromAsm() {}\n\nfunc Enter()\n\nfunc far() {}\n\nfunc local() {}\n\n//go:linkname offered\nfunc offered() {}\n",
        ),
        (
            "internal/a/a_amd64.s",
            "#include \"textflag.h\"\n\nTEXT ·Enter(SB), NOSPLIT, $0\n\t// CALL ·local(SB)\n\tCALL ·fromAsm(SB)\n\tCALL local<>(SB)\n\tRET\n",
        ),
        (
            "b/b.go",
            "package b\n\nimport _ \"unsafe\"\n\n//go:linkname secret example.com/app/internal/a.secret\nfunc secret()\n\nfunc Use() { secret() }\n",
        ),
        ("b/b.s", "TEXT ·b(SB), 0, $0\n\tJMP example·com∕app∕internal∕a·far(SB)\n"),
    ]);
    let of = |file: &str, name: &str| doubt(&root, file, name);
    assert_eq!(of("main.go", "goSide"), "possibly called_by_other_code main.go:5");
    assert_eq!(of("main.go", "addAll"), "possibly called_by_other_code main.go:10");
    assert_eq!(of("main.go", "unused"), "no no_use_found -");
    let a = "internal/a/a.go";
    assert_eq!(of(a, "secret"), "possibly called_by_other_code b/b.go:5");
    assert_eq!(of(a, "fromAsm"), "possibly called_by_other_code internal/a/a_amd64.s:5");
    assert_eq!(of(a, "Enter"), "possibly called_by_other_code internal/a/a_amd64.s:3");
    assert_eq!(of(a, "far"), "possibly called_by_other_code b/b.s:2");
    assert_eq!(of(a, "offered"), "possibly called_by_other_code internal/a/a.go:13");
    assert_eq!(of(a, "local"), "no no_use_found -");
}

#[test]
fn a_plugin_is_for_somebody_else() {
    let (_folder, root) = project(&[
        ("plug/plug.go", "package main\n\nfunc New() {}\n\nfunc inner() {}\n"),
        ("tool/tool.go", "package main\n\nfunc Run() {}\n\nfunc Gone() {}\n\nfunc main() {}\n"),
        (
            "host/host.go",
            "package host\n\nimport \"plugin\"\n\nfunc Load(p *plugin.Plugin) { p.Lookup(\"Run\") }\n",
        ),
    ]);
    assert_eq!(doubt(&root, "plug/plug.go", "New"), "unknown called_from_outside plug/plug.go:1");
    assert_eq!(doubt(&root, "plug/plug.go", "inner"), "no no_use_found -");
    assert_eq!(doubt(&root, "tool/tool.go", "Run"), "possibly named_in_text host/host.go:5");
    assert_eq!(doubt(&root, "tool/tool.go", "Gone"), "no no_use_found -");
}

/// Nobody calls these in the code, and still they run.
#[test]
fn go_runs_some_functions_itself() {
    let (_folder, root) = project(&[
        ("main.go", "package main\n\nfunc init() {}\n\nfunc main() {}\n"),
        (
            "a_test.go",
            "package main\n\nimport \"testing\"\n\nfunc TestMain(m *testing.M) {}\n\nfunc BenchmarkA(b *testing.B) {}\n",
        ),
    ]);
    for (file, name) in [
        ("main.go", "init"),
        ("main.go", "main"),
        ("a_test.go", "TestMain"),
        ("a_test.go", "BenchmarkA"),
    ] {
        assert_eq!(doubt(&root, file, name), "not listed, certain: false", "{name}");
    }
}

/// Both versions of `run` are linked, although a build has only one of them.
#[test]
fn links_between_files_say_that_builds_differ() {
    let (_folder, root) = project(&[
        ("run_windows.go", "package main\n\nfunc run() { more() }\n"),
        ("run_other.go", "//go:build !windows\n\npackage main\n\nfunc run() {}\n"),
        ("more_windows.go", "package main\n\nfunc more() { run() }\n"),
        ("main.go", "package main\n\nfunc main() { plain() }\n"),
        ("plain.go", "package main\n\nfunc plain() {}\n"),
    ]);
    let says_it = |text: &str| text.contains("doesn't know which files a build takes");
    for (file, differs) in [("run_other.go", true), ("run_windows.go", true), ("plain.go", false)] {
        let impact = ask(&root, &format!("impact {file} --json"));
        assert_eq!(says_it(impact["note"].as_str().unwrap_or_default()), differs, "{impact:#}");
        let answer = impact["answer"].as_str().unwrap();
        assert_eq!(answer.contains("knows of no missing one"), !differs, "{answer}");
        let list = ["query", "--json", "--recipe", "importers-of-file", "--params"];
        let found = codemap(&root, &[&list[..], &[&format!("target={file}")]].concat());
        assert_eq!(says_it(&found.err), differs, "{}{}", found.out, found.err);
    }
}

/// The case of gin: `msgpack` fits the interface, but the build tags exclude each other.
#[test]
fn a_list_of_types_says_that_builds_differ() {
    let (_folder, root) = project(&[
        (
            "a/binding.go",
            "//go:build !nomsgpack\n\npackage a\n\ntype Binding interface{ Bind() error }\n",
        ),
        (
            "a/binding_nomsgpack.go",
            "//go:build nomsgpack\n\npackage a\n\ntype Binding interface{ Bind() error }\n",
        ),
        (
            "a/msgpack.go",
            "//go:build !nomsgpack\n\npackage a\n\ntype msgpack struct{}\n\nfunc (msgpack) Bind() error { return nil }\n",
        ),
        (
            "b/b.go",
            "package b\n\ntype Saver interface{ Save() error }\n\ntype file struct{}\n\nfunc (file) Save() error { return nil }\n",
        ),
    ]);
    let says_it = |text: &str| text.contains("doesn't know which files a build takes");
    for (name, file, typ, differs) in
        [("Binding", "a/binding_nomsgpack.go", "msgpack", true), ("Saver", "b/b.go", "file", false)]
    {
        let params = format!("symbol_name={name},file_path={file},max_depth=1");
        let list = ["query", "--json", "--recipe", "type-descendants", "--params", &params];
        let found = codemap(&root, &list);
        assert!(found.out.contains(&format!("\"{typ}\"")), "{}", found.out);
        assert_eq!(says_it(&found.err), differs, "{}{}", found.out, found.err);
        let impact = ask(&root, &format!("impact {name} --in {file} --json"));
        assert_eq!(says_it(impact["note"].as_str().unwrap_or_default()), differs, "{impact:#}");
    }
}

/// `go build ./...` leaves out the same. moby has 8,547 such files in Git, and 2,402 of
/// its own.
#[test]
fn copies_of_packages_are_left_out() {
    let copy = "package y\n\nfunc Hi() {}\n";
    let main = "package main\n\nimport \"example.org/y\"\n\nfunc main() { y.Hi() }\n";
    let own = "package vendor\n\nfunc Mine() {}\n";
    let (_folder, root) = project(&[
        ("main.go", main),
        ("vendor/modules.txt", "# example.org/y v1.0.0\n"),
        ("vendor/example.org/y/y.go", copy),
        ("internal/vendor/vendor.go", own),
        ("internal/vendor/example.org/z/z.go", copy),
    ]);
    // Files in a `vendor` that Git doesn't track are out for all languages.
    for args in [&["init", "-q"][..], &["add", "-A"]] {
        assert!(Command::new("git").arg("-C").arg(&root).args(args).status().unwrap().success());
    }
    assert_eq!(codemap(&root, &["--full"]).code, Some(0));
    let sql = "SELECT path FROM files WHERE language = 'go' ORDER BY path";
    let answer: Value =
        serde_json::from_str(&codemap(&root, &["query", "--json", sql]).out).unwrap();
    let paths: Vec<&str> =
        answer.as_array().unwrap().iter().map(|row| row["path"].as_str().unwrap()).collect();
    assert_eq!(paths, ["internal/vendor/vendor.go", "main.go"]);
}

#[test]
fn a_question_that_finds_nothing_names_the_imports_of_go() {
    let imports = ["a", "b", "c", "d", "e", "f"]
        .map(|name| format!("import _ \"example.com/app/gone{name}\"\n"))
        .concat();
    let (_folder, root) =
        project(&[("a/a.go", &format!("package a\n\n{imports}\nfunc A() {}\n", "{}"))]);
    let answer = codemap(&root, &["impact", "a/a.go"]);
    let text = format!("{}{}", answer.out, answer.err);
    assert!(text.contains("by the lines `module` and `replace` of `go.mod`"), "{text}");
}
