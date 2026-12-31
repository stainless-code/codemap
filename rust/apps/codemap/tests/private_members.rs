//! `rename` of members that only their class can use. The compiler judges.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod compiled;

use compiled::{Project, text, tsconfig};
use serde_json::Value;

const FILE: &str = "src/a.ts";

/// The code afterwards, and the places that are left alone.
fn rename(code: &str, others: &[(&str, &str)], args: &[&str]) -> (Project, Vec<String>) {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [&[("tsconfig.json", &*config), (FILE, code)], others].concat();
    let project = Project::new(&files);
    assert_eq!(project.compile(), "", "before");
    let args = [&["rename"], args, &["--define-in", FILE, "--yes", "--json"]].concat();
    let output = project.run(&args);
    let answer: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(answer["applied"], true, "{answer}");
    let places = answer["skipped_uses"].as_array().into_iter().flatten();
    let places =
        places.map(|it| format!("{}:{}", it["file_path"].as_str().unwrap(), it["line_start"]));
    let places = places.collect();
    (project, places)
}

#[test]
fn several_classes_need_a_choice() {
    let class = "export class A { constructor(private size: number) { this.size; } }\n";
    let project = Project::new(&[(FILE, class), ("src/b.ts", class)]);
    let said = text(&project.run(&["rename", "size", "count", "--yes"]));
    assert!(
        said.contains("src/a.ts:1 is a private member of A, and others have the name too."),
        "{said}"
    );
    assert_eq!(project.read(FILE), class);
}

fn refusal(code: &str, others: &[(&str, &str)], args: &[&str]) -> String {
    let project = Project::new(&[&[(FILE, code)], others].concat());
    let output = project.run(&[&["rename"], args, &["--define-in", FILE, "--yes"]].concat());
    assert!(!output.status.success());
    assert_eq!(project.read(FILE), code);
    text(&output)
}

#[test]
fn a_hash_name_changes_in_its_class_alone() {
    let code = "export class A {
  #size = 1;
  get twice() { return this.#size * 2; }
  same(other: A) { return #size in other && other.#size === this.#size; }
  inner = class B { #size = 3; get() { return this.#size; } };
  deep = class C { get(a: A) { return a.#size; } };
  size = 4;
}
export class D { #size = 2; get() { return this.#size; } }
";
    let (project, left) = rename(code, &[], &["size", "count", "--define-line", "2"]);
    assert_eq!(
        project.read(FILE),
        "export class A {
  #count = 1;
  get twice() { return this.#count * 2; }
  same(other: A) { return #count in other && other.#count === this.#count; }
  inner = class B { #size = 3; get() { return this.#size; } };
  deep = class C { get(a: A) { return a.#count; } };
  size = 4;
}
export class D { #size = 2; get() { return this.#size; } }
"
    );
    assert_eq!(project.compile(), "");
    assert_eq!(left, [""; 0]);
}

#[test]
fn a_private_member_changes_where_this_is_the_object() {
    let code = "export class A {
  private size = 1;
  private list = [1].map((it) => it + this.size);
  same(other: A) { return other.size === this.size; }
  take() {
    const { size, list: { length } } = this;
    const { size: other = 2 } = this;
    function free(this: { size: string }) { return this.size; }
    return [size, length, other, this['size'], free, { size }, { size: 1 }.size];
  }
  static make() { return new A().size; }
}
export const size = 5;
";
    let test = "import { A } from './a';\n(new A() as any).size;\nnew A()['size'];\n";
    let args = ["size", "count", "--define-line", "2"];
    let (project, left) = rename(code, &[("src/a.test.ts", test)], &args);
    assert_eq!(
        project.read(FILE),
        "export class A {
  private count = 1;
  private list = [1].map((it) => it + this.count);
  same(other: A) { return other.size === this.count; }
  take() {
    const { count: size, list: { length } } = this;
    const { count: other = 2 } = this;
    function free(this: { size: string }) { return this.size; }
    return [size, length, other, this['count'], free, { size }, { size: 1 }.size];
  }
  static make() { return new A().size; }
}
export const size = 5;
"
    );
    let places = [
        "src/a.ts:4",
        "src/a.ts:8",
        "src/a.ts:9",
        "src/a.ts:11",
        "src/a.test.ts:2",
        "src/a.test.ts:3",
    ];
    assert_eq!(left, places);
}

#[test]
fn a_parameter_that_is_a_member_changes_as_both() {
    let code = "export class A {
  constructor(private readonly store: Map<string, number>, other: number) {
    store.set('a', other);
    this.store.set('b', other);
  }
  read() { return () => this.store.get('a'); }
}
new A(new Map(), 1).read();
";
    let (project, left) = rename(code, &[], &["store", "cache"]);
    assert_eq!(project.read(FILE), code.replace("store", "cache"));
    assert_eq!((project.compile(), left), (String::new(), Vec::new()));
}

#[test]
fn getters_setters_and_static_members_change_together() {
    let code = "export class A {
  private get size() { return 1; }
  private set size(it: number) { this.size = it; }
  private static all: A[] = [];
  static { this.all.push(new A()); }
  static add() { A.all.push(new A()); return this.all.length; }
  private run(): void;
  private run(it?: number): void { this.run(); }
}
";
    let (project, _) = rename(code, &[], &["size", "count"]);
    let expected = code
        .replace("get size", "get count")
        .replace("set size", "set count")
        .replace("this.size", "this.count");
    assert_eq!((project.read(FILE), project.compile()), (expected, String::new()));
    let (project, left) = rename(code, &[], &["all", "every"]);
    assert_eq!(
        (project.read(FILE), project.compile()),
        (code.replace("all", "every"), String::new())
    );
    assert_eq!(left, [""; 0]);
    let (project, _) = rename(code, &[], &["run", "start"]);
    assert_eq!(
        (project.read(FILE), project.compile()),
        (code.replace("run", "start"), String::new())
    );
}

#[test]
fn what_others_can_use_is_refused() {
    let is_a_member = "codemap can't find every use of a class member";
    let base = ("src/base.ts", "export class Base { run() {} }\n");
    for (code, args, why) in [
        ("export class A { size = 1 }\n", ["size", "count"], is_a_member),
        ("export class A { protected size = 1 }\n", ["size", "count"], is_a_member),
        (
            "export class A { constructor(public size: number) {} }\n",
            ["size", "count"],
            is_a_member,
        ),
        (
            "export class A { @column private size = 1 }\n",
            ["size", "count"],
            "a decorator of \"size\" may use the name",
        ),
        (
            "export class A { private size = 1; count() {} }\n",
            ["size", "count"],
            "\"count\" is already used at src/a.ts:1",
        ),
        (
            "export class A { #size = 1; #count = 2 }\n",
            ["size", "count"],
            "\"count\" is already used at src/a.ts:1",
        ),
        ("export class A { private constructor() {} }\n", ["constructor", "make"], is_a_member),
        (
            "export class A { private size = 1 }\nexport class B { size = this }\n",
            ["size", "count"],
            "more than one class has a member \"size\": src/a.ts:1 (property), src/a.ts:2 (property).",
        ),
        (
            "export class A { constructor(private size: number) {} }\nexport class B { constructor(private size: number) {} }\n",
            ["size", "count"],
            "src/a.ts has more than one definition of \"size\": src/a.ts:1 (param), src/a.ts:2 (param).",
        ),
        (
            "import { Base } from './base';\nexport class A extends Base { private size = 1 }\n",
            ["size", "run"],
            "\"run\" is already used at src/base.ts:1",
        ),
    ] {
        let said = refusal(code, &[base], &args);
        assert!(said.contains(why), "{code}: {said}");
    }
}
