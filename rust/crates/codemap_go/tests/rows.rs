//! What a small file becomes. Whole projects are in `scripts/known-answers/go`.

use codemap_db::rows::{Read, Rows, Table};
use codemap_facts::Extracted;
use codemap_go::{NoPackages, Packages, outline};

fn extract(source: &str, path: &str, rows: &mut Rows, project: &dyn Packages) -> Extracted {
    codemap_go::extract(source, path, rows, &|rows, _| rows.text(path), false, project)
}

/// The values of each row, with `-` for none.
fn rows_in<const N: usize>(
    path: &str,
    source: &str,
    table: Table,
    columns: [&str; N],
) -> Vec<String> {
    let mut rows = Rows::default();
    extract(source, path, &mut rows, &NoPackages);
    let shown = |value: Read| {
        let text = value.text().map(ToOwned::to_owned);
        text.or_else(|| value.number().map(|one| one.to_string())).unwrap_or_else(|| "-".to_owned())
    };
    rows.read(table, columns).map(|row| row.map(shown).join(" ")).collect()
}

fn rows<const N: usize>(source: &str, table: Table, columns: [&str; N]) -> Vec<String> {
    rows_in("store/a.go", source, table, columns)
}

const STORE: &str = r#"// Package store keeps things.
package store

import (
	"fmt"
	log "github.com/a/go-log/v2"
	_ "embed"
	. "strings"
)

// Limit says how many.
//
//go:generate stringer
const Limit = 3

const (
	first, second = "a\tb", -1
	third // the last one
)

var ErrNone = fmt.Errorf("none")

// Store holds them.
type Store[K comparable] struct {
	sync.Mutex
	*Base
	Items map[K]string `json:"items"` // by key
	a, b  int
}

type (
	Reader interface {
		fmt.Stringer
		Read(p []byte) (n int, err error)
	}
	Handler func(*Store[string]) error
	Alias = Store[int]
)

// Add adds.
func (s *Store[K]) Add(key K, values ...string) (int, error) {
	for _, value := range values {
		if value != "" && len(values) > 0 {
			s.Items[key] = value
		} else {
			return 0, ErrNone
		}
	}
	check := func(n int) bool {
		return n > 0
	}
	log.Print(check(1))
	return len(values), nil
}

func Map[T any](all []T, _ func(T) T) []T
"#;

#[test]
fn declarations() {
    let columns = ["kind", "parent_name", "name", "line_start", "line_end", "is_exported"];
    let expected = [
        "const - Limit 14 14 1",
        "const - first 17 17 0",
        "const - second 17 17 0",
        "const - third 18 18 0",
        "var - ErrNone 21 21 1",
        "struct - Store 24 29 1",
        "property Store Items 27 27 1",
        "property Store a 28 28 0",
        "property Store b 28 28 0",
        "interface - Reader 32 35 1",
        "method Reader Read 34 34 1",
        "type - Handler 36 36 1",
        "type - Alias 37 37 1",
        "method Store Add 41 54 1",
        "function Add check 49 51 0",
        "function - Map 56 56 1",
    ];
    assert_eq!(rows(STORE, Table::Symbols, columns), expected);
}

#[test]
fn signatures_are_as_they_are_written() {
    let expected = [
        "Limit",
        "first",
        "second",
        "third",
        "ErrNone",
        "type Store[K comparable] struct",
        "Items map[K]string `json:\"items\"`",
        "a int",
        "b int",
        "type Reader interface",
        "Read(p []byte) (n int, err error)",
        "type Handler func(*Store[string]) error",
        "type Alias = Store[int]",
        "Add(key K, values ...string) (int, error)",
        "check(n int) bool",
        "Map[T any](all []T, _ func(T) T) []T",
    ];
    assert_eq!(rows(STORE, Table::Symbols, ["signature"]), expected);
    let returns = rows(STORE, Table::Symbols, ["return_type"]);
    assert_eq!(returns[13..], ["(int, error)", "bool", "[]T"]);
    let values = rows(STORE, Table::Symbols, ["value"]);
    assert_eq!(values[..4], ["3", "a\tb", "-1", "-"]);
}

#[test]
fn a_comment_belongs_to_what_stands_below_or_before_it() {
    let docs = rows(STORE, Table::Symbols, ["name", "doc_comment"]);
    let with_text: Vec<&str> =
        docs.iter().map(|doc| &**doc).filter(|doc| !doc.ends_with(" -")).collect();
    let expected = [
        "Limit Limit says how many.",
        "third the last one",
        "Store Store holds them.",
        "Items by key",
        "Add Add adds.",
    ];
    assert_eq!(with_text, expected);

    let source = "package p\n\nvar a = 1 // of a\nvar b = 2\n\n// apart\n\nvar c = 3\n\n/*\nBlock\n*/\nfunc d() {}\n";
    let docs = rows(source, Table::Symbols, ["name", "doc_comment"]);
    assert_eq!(docs, ["a of a", "b -", "c -", "d Block"]);
}

/// Such a function has no symbol, but its variables aren't those of the file.
#[test]
fn what_a_function_without_a_name_declares_is_its_own() {
    let source = "package p\nvar a = b{run: func() {\n\tvar c = 1\n\td := func() {}\n\te()\n}}\n";
    let found = rows(source, Table::Symbols, ["kind", "name", "scope_local_id", "is_exported"]);
    assert_eq!(found, ["var a 0 0", "function d 1 0"]);
    let calls = rows(source, Table::Calls, ["caller_scope", "callee_name"]);
    assert_eq!(calls, ["<module> e"]);
}

#[test]
fn numbers_of_functions() {
    let columns = ["name", "complexity", "cognitive_complexity", "nesting_depth", "param_count"];
    let found = rows(STORE, Table::Symbols, columns);
    // A function in another one counts for both.
    assert_eq!(found[13..], ["Add 4 5 2 2", "check 1 0 0 1", "Map 1 0 0 2"]);

    for (body, complexity, cognitive) in [
        ("if a {\n} else if b {\n} else {\n}", 3, 3),
        ("for {\n\tif a {\n\t}\n}", 3, 3),
        ("switch a {\ncase 1, 2:\ncase 3:\ndefault:\n}", 3, 1),
        ("switch v := a.(type) {\ncase int:\n\tif v > 0 {\n\t}\n}", 3, 3),
        ("select {\ncase <-a:\ncase b <- 1:\ndefault:\n}", 3, 1),
        ("_ = a && b && c || d", 4, 2),
        ("_ = a && !(b && c)", 3, 2),
        ("_ = a && (b && c)", 3, 1),
        ("_ = (a && b) == (c && d)", 3, 2),
        ("f()\nf()", 1, 1),
        ("outer:\nfor range a {\n\tcontinue outer\n}", 2, 2),
        ("defer func() {\n\tif a {\n\t}\n}()", 2, 2),
        ("if x := g(); x && y {\n}", 3, 2),
    ] {
        let source = format!("package p\nfunc f() {{\n{body}\n}}\n");
        let found = rows(&source, Table::Symbols, ["complexity", "cognitive_complexity"]);
        assert_eq!(found, [format!("{complexity} {cognitive}")], "{body}");
    }
}

#[test]
fn imports_have_the_name_that_the_file_uses() {
    let imports = rows(STORE, Table::Imports, ["source", "kind", "line_number"]);
    let expected =
        ["fmt import 5", "github.com/a/go-log/v2 import 6", "embed import 7", "strings import 8"];
    assert_eq!(imports, expected);
    let names = |source: &str| {
        rows(source, Table::ImportSpecifiers, ["source", "imported_name", "local_name", "kind"])
    };
    // One for each name that is used. A package without one stands for itself.
    // `Base` can only be from the package with the dot, `K` is the type of the receiver.
    let expected = [
        "fmt Errorf fmt.Errorf named",
        "fmt Stringer fmt.Stringer named",
        "github.com/a/go-log/v2 Print log.Print named",
        "embed   side-effect",
        "strings Base Base named",
    ];
    assert_eq!(names(STORE), expected);
    let source = "package p\nimport \"a/yaml.v3\"\nimport \"b\"\nvar c = yaml.D(yaml.E, yaml.D)\n";
    let expected = ["a/yaml.v3 D yaml.D named", "a/yaml.v3 E yaml.E named", "b * b namespace"];
    assert_eq!(names(source), expected);
}

/// The name of a package is in its files, not in its path.
#[test]
fn the_project_knows_the_names_of_its_packages() {
    struct Project;
    impl Packages for Project {
        fn name_of(&self, path: &str) -> Option<String> {
            (path == "x/lib").then(|| "store".to_owned())
        }
        fn files_with(&self, path: &str, name: &str) -> Vec<String> {
            let files: &[&str] = match (path, name) {
                ("x/lib", "New" | "Store") => &["lib/new.go"],
                ("x/lib", "Lock") => &["lib/lock_unix.go", "lib/lock_windows.go"],
                _ => &[],
            };
            files.iter().map(|&file| file.to_owned()).collect()
        }
        fn files_that_run(&self, path: &str) -> Vec<String> {
            if path == "x/driver" { vec!["driver/init.go".to_owned()] } else { Vec::new() }
        }
        fn siblings_with(&self, package: &str, name: &str) -> Vec<String> {
            match (package, name) {
                ("p", "helper") => vec!["b.go".to_owned()],
                _ => Vec::new(),
            }
        }
    }
    let mut rows = Rows::default();
    let source = "package p\nimport (\n\"x/lib\"\n_ \"x/driver\"\n\"fmt\"\n)\nvar a store.Store = store.New(store.Lock, store.Gone, fmt.Sprint(), helper)\n";
    extract(source, "a.go", &mut rows, &Project);
    // One for each file, with the names that are in it.
    let imports = rows.read(Table::Imports, ["source", "resolved_path"]);
    let text = |cell: &Read| cell.text().unwrap_or("-").to_owned();
    let imports: Vec<_> = imports.map(|row| row.map(|cell| text(&cell)).join(" ")).collect();
    let expected = [
        "x/lib -",
        "x/lib lib/lock_unix.go",
        "x/lib lib/lock_windows.go",
        "x/lib lib/new.go",
        "x/driver driver/init.go",
        "fmt -",
    ];
    assert_eq!(imports, expected);
    let names = rows.read(Table::ImportSpecifiers, ["imported_name"]);
    let names: Vec<_> = names.map(|[name]| text(&name)).collect();
    assert_eq!(names, ["Gone", "Lock", "Lock", "Store", "New", "", "Sprint"]);
    let links = rows.read(Table::Dependencies, ["to_path", "kind"]);
    let links: Vec<_> = links.map(|row| row.map(|cell| text(&cell)).join(" ")).collect();
    let expected = [
        "b.go package",
        "driver/init.go static",
        "lib/lock_unix.go static",
        "lib/lock_windows.go static",
        "lib/new.go static",
    ];
    assert_eq!(links, expected);
}

#[test]
fn names_of_the_package_are_noted_and_variables_are_not() {
    let source = r#"package p

import "net/http"

var Client = http.Get

func (s *Store) Do(given http.Header, n int) (err error) {
	local := given
	s.last, count = local.Get(Key), n
	other.Name.First = helper(nil, max(1, n))
	_ = map[string]int{Key: 1}
	_ = Options{Name: value}
	switch v := local.(type) {
	case *Special:
		v.Run()
	}
	return err
}
"#;
    let columns = ["name", "kind", "is_qualifier", "is_write", "line_start"];
    let expected = [
        "http value 1 0 5",
        "Get value 0 0 5",
        "Store type 0 0 7",
        "http value 1 0 7",
        "Header type 0 0 7",
        "Get member 0 0 9",
        "Key value 0 0 9",
        "last member 0 1 9",
        "count value 0 1 9",
        "helper value 0 0 10",
        "max value 0 0 10",
        "other value 0 0 10",
        "Name member 0 0 10",
        "First member 0 1 10",
        "Key value 0 0 11",
        "Options type 0 0 12",
        "Name member 0 0 12",
        "value value 0 0 12",
        "Special type 0 0 14",
        "Run member 0 0 15",
    ];
    assert_eq!(rows(source, Table::References, columns), expected);
    let exports = rows(source, Table::Exports, ["name", "kind"]);
    assert_eq!(exports, ["Client value"]);
}

/// Linking walks this way to the method, see `values.rs`.
#[test]
fn a_call_says_what_is_known_about_its_object() {
    for (code, expected) in [
        ("s.M()", ":*Store"),
        ("s.pool.M()", ":*Store.pool"),
        ("given.M()", ":http.Header"),
        ("many.M()", ":[]*Item"),
        ("a := New()\na.M()", "New()"),
        ("a, err := http.Open(1)\na.M()", "http.Open()#0"),
        ("a := &Item{}\na.M()", ":Item"),
        ("a := new(Item)\na.M()", ":Item"),
        ("var a http.Client\na.M()", ":http.Client"),
        ("for _, a := range many {\na.M()\n}", ":*Item"),
        ("for a := range given {\na.M()\n}", ":http.Header{}"),
        ("many[0].M()", ":*Item"),
        ("a, ok := s.items[1]\na.M()", ":*Store.items[]"),
        ("x.(*Item).M()", ":*Item"),
        ("switch a := x.(type) {\ncase *Item:\na.M()\n}", ":*Item"),
        ("New().Get(1).M()", "New().Get()"),
        ("Shared.M()", "Shared"),
        ("(<-s.done).M()", ":*Store.done[]"),
        ("(*Item)(nil).M()", ":*Item"),
        ("many = append(many, x)\na := append(many, x)\na.M()", ":[]*Item"),
        ("Make[int](1).M()", "Make[]()"),
        // What has no name outside of the function is taken apart here.
        (
            "for _, a := range []struct {\nname string `json:\"n\"`\nin, back *Item // both\n}{{}} {\na.back.M()\n}",
            ":*Item",
        ),
        ("type box struct{ inner map[string]*Item }\nvar a []box\na[0].inner[k].M()", ":*Item"),
        ("type box []*Item\na := box(many)\na[0].M()", ":*Item"),
        ("type box struct{ next *box; at Item }\nvar a box\na.at.M()", ":Item"),
        ("type box struct{ next *box; at Item }\nvar a box\na.next.at.M()", "-"),
        ("a := func(n int) *Item { return nil }\na(1).M()", ":*Item"),
        ("a := func() (b *Item, err error) { return }\nb, err := a()\nb.M()", ":*Item"),
        // Nobody knows.
        ("a := func() {}\na.M()", ":func()"),
        ("t.M()", "-"),
        ("(a + b).M()", "-"),
        ("http.M()", "-"),
    ] {
        let source = format!(
            "package p\nimport \"net/http\"\nfunc (s *Store) f(given http.Header, x any, many ...*Item) {{\n{code}\n}}\n",
        );
        // The type `T` can be any.
        let source = source
            .replace("\nt.M()", "\ng(func(t T) { t.M() })")
            .replace("(s *Store)", if code == "t.M()" { "(s *Store[T])" } else { "(s *Store)" });
        let calls = rows(&source, Table::Calls, ["callee_name", "receiver_type"]);
        let of_m: Vec<_> = calls.iter().filter_map(|call| call.split_once("M ")).collect();
        assert_eq!(of_m[0].1, expected, "{code}");
    }
}

#[test]
fn a_type_is_made_of_others() {
    let columns = ["child_name", "child_kind", "base_simple_name", "base_qualified_name"];
    let expected = [
        "Store struct Mutex sync.Mutex",
        "Store struct Base -",
        "Reader interface Stringer fmt.Stringer",
    ];
    assert_eq!(rows(STORE, Table::TypeHeritage, columns), expected);
}

#[test]
fn calls_have_the_names_of_the_code() {
    let columns = ["caller_scope", "callee_name", "line_start", "args_count"];
    let calls = |source: &str| rows(source, Table::Calls, columns);
    let expected = [
        "<module> fmt.Errorf 21 1",
        "Store.Add len 43 1",
        "Store.Add log.Print 52 1",
        "Store.Add check 52 1",
        "Store.Add len 53 1",
    ];
    assert_eq!(calls(STORE), expected);

    for (code, expected) in [
        ("a.b().c()", vec!["b().c 0", "a.b 0"]),
        ("a[0]()", vec!["a 0"]),
        ("a[0].b()", vec!["*.b 0"]),
        ("Map[int, string](x...)", vec!["Map -"]),
        ("string(x)", vec![]),
        ("[]byte(x)", vec![]),
        ("(*T)(x)", vec![]),
        ("func() { a() }()", vec!["a 0"]),
        ("go a(b())", vec!["a 1", "b 0"]),
        ("defer a.b()", vec!["a.b 0"]),
        ("T{A: a(), B: {b()}}", vec!["a 0", "b 0"]),
        ("x.(T).y()", vec!["*.y 0"]),
        ("(&T{}).y()", vec!["*.y 0"]),
    ] {
        let code = if code.starts_with("T{") { format!("_ = {code}") } else { code.to_owned() };
        let source = format!("package p\nfunc f() {{\n{code}\n}}\n");
        let found = rows(&source, Table::Calls, ["callee_name", "args_count"]);
        assert_eq!(found, expected, "{code}");
    }
}

/// A variable can hold any function, so its name says nothing about the call.
#[test]
fn a_variable_hides_what_has_its_name() {
    let scope_of = |body: &str| {
        let source = format!("package p\nfunc f(given func()) {{\n{body}\n}}\n");
        rows(&source, Table::Calls, ["callee_name", "scope_local_id"])
            .into_iter()
            .find_map(|row| row.strip_prefix("helper ").map(ToOwned::to_owned))
    };
    for hidden in [
        "helper := given\nhelper()",
        "var helper func()\nhelper()",
        "for _, helper := range all {\nhelper()\n}",
        "if helper := given; helper != nil {\nhelper()\n}",
        "if helper := given; a {\n} else {\nhelper()\n}",
        "switch helper := x.(type) {\ncase func():\nhelper()\n}",
        "select {\ncase helper := <-all:\nhelper()\n}",
        "g(func(helper func()) {\nhelper()\n})",
        "var helper, b = g()\nhelper()",
        "const helper = 1\nhelper()",
        "{\nhelper := given\n{\nhelper()\n}\n}",
    ] {
        assert_eq!(scope_of(hidden).as_deref(), Some("-"), "{hidden}");
    }
    for seen in [
        "helper()",
        // Its own value is read before the name is there.
        "helper := helper()",
        "if helper := given; a {\n}\nhelper()",
        "for _, helper := range all {\n}\nhelper()",
        "{\nhelper := given\n}\nhelper()",
        "helper := func() {}\nhelper()",
        "_, a = g(func(helper int) {}), 1\nhelper()",
    ] {
        assert_eq!(scope_of(seen).as_deref(), Some("1"), "{seen}");
    }
}

#[test]
fn tests_are_what_go_test_runs() {
    let source = r#"package p

func TestAdd(t *testing.T) {
	t.Run("empty", func(t *testing.T) {
		t.Skip("later")
		t.Run("inner", func(t *testing.T) {})
	})
	t.Run(name, func(t *testing.T) {})
	if testing.Short() {
		t.Skip()
	}
}
func Test_add(t *testing.T) { t.SkipNow() }
func Testify(t *testing.T) {}
func TestMain(m *testing.M) {}
func TestHelper(t *testing.T, more int) {}
func (s *Suite) TestMethod(t *testing.T) {}
func FuzzAdd(f *testing.F) {}
func ExampleAdd() {}
func BenchmarkAdd(b *testing.B) {}
"#;
    let columns =
        ["name", "kind", "line_start", "line_end", "is_skipped", "is_conditional", "framework"];
    let expected = [
        "TestAdd test 3 12 0 1 go-test",
        "empty test 4 7 1 0 go-test",
        "inner test 6 6 0 0 go-test",
        "Test_add test 13 13 1 0 go-test",
        "FuzzAdd test 18 18 0 0 go-test",
        "ExampleAdd test 19 19 0 0 go-test",
    ];
    assert_eq!(rows_in("a_test.go", source, Table::TestSuites, columns), expected);
    assert_eq!(rows_in("a.go", source, Table::TestSuites, columns), Vec::<String>::new());
}

#[test]
fn some_calls_say_something_by_themselves() {
    let source = r#"package main

import (
	"fmt"
	"os"
	"runtime"
)

func main() {
	fmt.Println(os.Getenv("HOME"))
	fmt.Sprint(1)
	runtime.Breakpoint()
	panic("no " + "way")
	println := fmt.Errorf
	println("x")
	os := other
	os.Getenv("NONE")
}
func (a A) main() {}
"#;
    let found = rows(source, Table::RuntimeMarkers, ["kind", "detail", "line_start"]);
    let expected = [
        "main - 9",
        "console fmt.Println 10",
        "process-env HOME 10",
        "debugger - 12",
        "throw \"no \" + \"way\" 13",
    ];
    assert_eq!(found, expected);
}

#[test]
fn parameters() {
    let source = "package p\nfunc (r *R) f(a, b *Context, _ int, more ...[]string) {}\nfunc g(int, string) {}\n";
    let columns = ["owner_name", "position", "name", "type_text", "is_rest", "column_start"];
    let expected = [
        "f 0 a *Context 0 14",
        "f 1 b *Context 0 17",
        "f 2 _ int 0 29",
        "f 3 more ...[]string 1 36",
    ];
    assert_eq!(rows(source, Table::FunctionParams, columns), expected);
}

#[test]
fn notes_count_only_in_comments() {
    let source =
        "package p\n\n// TODO: this\nvar a = \"TODO: not this\"\n\n/* FIXME(anna): that */\n";
    let found = extract(source, "a.go", &mut Rows::default(), &NoPackages);
    let notes: Vec<_> =
        found.markers.iter().map(|one| (&*one.kind, &*one.content, one.line_number)).collect();
    assert_eq!(notes, [("TODO", "this", 3), ("FIXME", "anna: that", 6)]);
}

#[test]
fn functions_with_the_same_structure_have_the_same_hash() {
    let hash = |code: &str| {
        let source = format!("package p\n{code}\n");
        rows(&source, Table::Symbols, ["body_hash"]).pop().unwrap()
    };
    let one = hash("func a(x int) int {\n\tb := x + 1 // more\n\treturn b\n}");
    assert_eq!(one, hash("func c(text string) string {\n\td := text + 25\n\n\treturn d\n}"));
    assert_ne!(one, hash("func c(x int) int {\n\td := x - 25\n\treturn d\n}"));
    let call = |code: &str| hash(&format!("func a() {{\n\tb(\n\t\tc,\n{code})\n\tb()\n}}"));
    assert_eq!(call("\t\tdef,\n\t"), call("\t\tg"));
    assert_eq!(hash("func a() int { return 1 }"), "-");
}

#[test]
fn columns_count_as_in_an_editor() {
    let source = "package p\nfunc größe() { /* 😀 */ rufe(\"ä\", übe()) }\n";
    let columns = ["callee_name", "column_start", "column_end"];
    assert_eq!(rows(source, Table::Calls, columns), ["rufe 24 28", "übe 34 37"]);
    let with_mark = format!("\u{feff}{source}");
    assert_eq!(rows(&with_mark, Table::Calls, columns), ["rufe 24 28", "übe 34 37"]);
    let with_returns = source.replace('\n', "\r\n");
    assert_eq!(rows(&with_returns, Table::Calls, columns), ["rufe 24 28", "übe 34 37"]);
}

const BROKEN: &str = r#"package p

import "fmt"

// A stays.
func A() {
	fmt.Println(1)
}

func B(x int) {
	if x > {
		fmt.Println(2)
	}
	fmt.Print(3)
}

type C struct {
	d int
}

// E stays too.
func E() { fmt.Print(4) }
"#;

#[test]
fn a_mistake_costs_only_its_own_lines() {
    let columns = ["name", "line_start", "line_end", "doc_comment"];
    let expected =
        ["A 6 8 A stays.", "B 10 15 -", "C 17 19 -", "d 18 18 -", "E 22 22 E stays too."];
    assert_eq!(rows(BROKEN, Table::Symbols, columns), expected);
    let errors = rows(BROKEN, Table::ParseErrors, ["line", "column", "message"]);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert!(errors[0].starts_with("11 "), "{errors:?}");

    let failure = extract(BROKEN, "a.go", &mut Rows::default(), &NoPackages).failure;
    assert!(failure.is_some_and(|failure| failure.starts_with("syntax error: ")));
}

#[test]
fn every_broken_file_says_so() {
    let names = |source: &str| rows(source, Table::Symbols, ["name"]);
    for (source, expected) in [
        // One `}` too few, and one too many.
        ("package p\nfunc a() {\n\tif b {\n\t\tc()\n}\n\nfunc d() {}\n", vec!["a", "d"]),
        (
            "package p\n// 1\n// 2\n// 3\n// 4\n// 5\nfunc a() {\n\tc()\n}\n}\n\nfunc d() {}\n",
            vec!["a", "d"],
        ),
        // A text and a comment without an end.
        ("package p\nfunc a() {\n\tb(`c)\n}\n\nfunc d() {}\n", vec!["a", "d"]),
        ("package p\nfunc a() {\n\tb(\"c)\n}\n\nfunc d() {}\n", vec!["a", "d"]),
        ("package p\nfunc a() {}\n/* no end\n", vec!["a"]),
        // The end is missing.
        ("package p\nfunc a() {\n\tb(\n", vec!["a"]),
        ("package\n\nfunc a() {}\n", vec!["a"]),
        ("func a() {}\n", vec!["a"]),
        ("package p\nconst (\n\ta = 1\n\tb = = 2\n\tc = 3\n)\n", vec!["a", "c"]),
        ("package p\nfunc a() {}\nimport \"b\"\nfunc c() {}\n", vec!["a", "c"]),
        ("package p\nfunc (s *S) a(b int {\n\tc()\n}\nfunc d() {}\n", vec!["a", "d"]),
        ("package p\ntype a struct\n\tb int\n}\nfunc d()\n\te()\n}\n", vec!["a", "d"]),
        ("package p\nconst (\n\ta = 1\n\tb = 2\n\nfunc d() {}\n", vec!["a", "b", "d"]),
        ("package p\nvar a = map[string]int{\n\t\"b\": 1,\n\t\"c", vec!["a"]),
        // The parser takes these.
        ("package p\nfunc a(b int c int) {}\n", vec!["a"]),
        ("package p\nfunc a() {\n\tswitch b c {\n\t}\n}\n", vec!["a"]),
        ("package p\nfunc a() {} func b() {}\n", vec!["a", "b"]),
        ("package p\nvar a = []int{1, 2 3}\n", vec!["a"]),
        ("package p\nfunc a() {\n\tb c := 1\n}\n", vec!["a"]),
        ("package p\nvar a = 1 var b = 2\n", vec!["a", "b"]),
        ("package p\ntype a struct {\n\tb int c int\n}\n", vec!["a", "b", "c"]),
        ("<<<<<<< HEAD\npackage p\n", vec![]),
        ("", vec![]),
    ] {
        assert_eq!(names(source), expected, "{source}");
        let errors = rows(source, Table::ParseErrors, ["message"]);
        assert!(!errors.is_empty(), "{source}");
    }
}

#[test]
fn deep_code_is_read_or_refused_but_never_ends_the_process() {
    for deep in [
        format!("if a {{\n}}{}\n", " else if a {\n}".repeat(20_000)),
        format!("x := {}a", "!".repeat(20_000)),
        format!("x := {}a", "a + ".repeat(20_000)),
        format!("x := a{}", ".b()".repeat(20_000)),
        format!("x := {}{}", "(".repeat(20_000), ")".repeat(20_000)),
        format!("x := {}a", "*".repeat(2_000_000)),
        format!("{}f()", "a: ".repeat(20_000)),
        format!("var x {}int", "func() ".repeat(20_000)),
    ] {
        let source = format!("package p\nfunc f() {{\n{deep}\n}}\nfunc g() {{}}\n");
        let found = rows(&source, Table::Symbols, ["name"]);
        assert!(found.contains(&"g".to_owned()), "{}", &deep[..40]);
    }
}

#[test]
fn an_outline_has_the_symbols_of_the_index() {
    let declared = outline(STORE, "a.go").unwrap();
    assert_eq!(declared.len(), 16);
    let check = declared.iter().find(|one| one.name == "check").unwrap();
    assert!(check.is_in_scope && check.has_body);
    assert_eq!((check.name_line, check.name_column), (49, 1));
}

/// `Second` in `First Level = iota; Second` is a `Level`, too.
#[test]
fn a_constant_without_a_value_repeats_the_one_before() {
    let source = "package p\nconst (\n\tFirst Level = iota\n\tSecond\n\t_\n\tThird\n\tname = \"a\"\n\tother\n)\nconst (\n\tx = Level(1)\n\ty\n)\n";
    let types = rows(source, Table::Symbols, ["name", "value_type"]);
    let expected = [
        "First Level",
        "Second Level",
        "Third Level",
        "name -",
        "other -",
        "x =Level()",
        "y =Level()",
    ];
    assert_eq!(types, expected);
}
