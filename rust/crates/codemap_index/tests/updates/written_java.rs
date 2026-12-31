//! Which method a call runs in Java, as the types say it that everybody writes there.

use super::{Project, Way};

const SHOP: &[(&str, &str)] = &[
    (
        "shop/Store.java",
        "package shop;
public class Store extends Base<Repo> implements Saves {
  public static final Store MAIN = new Store();
  Repo repo;
  Repo[] all;
  public Store() {}
  public Store(int size) {}
  public void save() {}
  public void add(int one) {}
  public void add(String one) {}
  public Store with(int one) { return this; }
  public Store with(String one) { return this; }
  public Repo repo() { return repo; }
  public static Store open() { return MAIN; }
  public <T extends Repo> T made() { return null; }
  public static class Part { void turn() {} }
}
",
    ),
    (
        "shop/Base.java",
        "package shop;
public class Base<T> {
  T held;
  public void close() {}
  protected void add(long one, long two) {}
  public T held() { return held; }
  public interface Inner { void run(); }
}
",
    ),
    (
        "shop/Saves.java",
        "package shop;\npublic interface Saves { void save(); default void later() {} }\n",
    ),
    (
        "shop/Repo.java",
        "package shop;\npublic class Repo { public void get() {} public void all(String... names) {} }\n",
    ),
    ("shop/Point.java", "package shop;\npublic record Point(Repo at) {}\n"),
    (
        "shop/Outside.java",
        "package shop;\npublic class Outside extends org.lib.Thing { void own() {} }\n",
    ),
    ("other/Repo.java", "package other;\npublic class Repo { public void get() {} }\n"),
];

/// What stands in a class, and where its calls lead. `-`: nobody knows. `Store?`: one of
/// several methods of that type. `library`: no method of the project.
const KNOWN: &[(&str, &str)] = &[
    ("void f(Store s) { s.save(); }", "Store.save"),
    ("void f(Store s) { s.close(); s.later(); }", "Base.close Saves.later"),
    ("void f(Store s) { s.repo().get(); }", "Repo.get Store.repo"),
    ("void f(Store s) { s.repo.get(); s.all[0].get(); }", "Repo.get Repo.get"),
    ("void f() { Store.MAIN.save(); Store.open().save(); }", "Store.save Store.save Store.open"),
    ("void f() { var s = new Store(); s.save(); }", "Store.Store Store.save"),
    ("void f(Object o) { ((Store) o).save(); }", "Store.save"),
    ("void f(Object o) { if (o instanceof Store s) s.save(); }", "Store.save"),
    ("void f(java.util.List<Store> all) { for (Store s : all) s.save(); }", "Store.save"),
    ("Store s;\nvoid f() { s.save(); this.s.save(); }", "Store.save Store.save"),
    ("Store s;\nvoid f(Repo s) { s.get(); }", "Repo.get"),
    ("void f(shop.Store s) { s.save(); }", "Store.save"),
    ("void f(other.Repo r) { r.get(); }", "Repo.get"),
    ("void f(Store.Part p) { p.turn(); }", "Part.turn"),
    // A bound says what a value has, but not which method it is for whoever gets one.
    ("<T extends Store> void f(T s) { s.save(); }", "Store.save"),
    ("void f(Store s) { s.made().get(); s.held().get(); }", "- Store.made - Base.held"),
    ("<Store> void f(Store s) { s.save(); }", "-"),
    // Overloads: by the number of arguments, and otherwise all of them.
    ("void f() { new Store(); new Store(3); new Repo(); }", "Store.Store Store.Store Repo"),
    ("void f(Store s) { s.add(1); s.add(1, 2); }", "Store? Base.add"),
    ("void f(Store s) { s.with(1).with(\"a\").save(); }", "Store.save Store? Store?"),
    ("void f(Repo r) { r.all(); r.all(\"a\", \"b\"); }", "Repo.all Repo.all"),
    // Nobody writes a method for a field of a record.
    ("void f(Point p) { p.at().get(); }", "Repo.get Point.at"),
    ("void f(Store s) { Runnable r = () -> s.save(); }", "Store.save"),
    ("void f() { use(s -> s.save()); }", "- -"),
    // A class without a name.
    (
        "void f(Store s) { new Repo() { void own() { s.save(); get(); } }; }",
        "Repo Store.save Repo.get",
    ),
    ("void f() { new Repo() { void get() {} void own() { get(); this.get(); } }; }", "Repo - -"),
    ("void f() { new Repo() { public void get() {} }.get(); }", "- Repo"),
    ("void f() { new Base<Repo>() { void own(Inner i) { i.run(); } }; }", "Base -"),
    ("void f() { class Repo { void get() {} } new Repo().get(); }", "Repo.get f.Repo"),
    // Other projects.
    ("void f(String s) { s.trim().length(); \"a\".length(); }", "library library library"),
    ("void f(Outside o) { o.own(); o.start(); o.toString(); }", "Outside.own library library"),
    ("void f(java.util.Optional<Store> o) { o.get().save(); }", "- library"),
    ("void f(Store s) { s.gone(); }", "-"),
];

fn targets(project: &Project, file: &str) -> String {
    project.ask(&format!(
        "SELECT coalesce(group_concat(target, ' '), '') FROM (
           SELECT CASE
             WHEN s.id IS NOT NULL THEN coalesce(s.parent_name || '.', '') || s.name
             WHEN c.callee_resolution_kind = 'library' THEN 'library'
             WHEN r.id IS NOT NULL THEN r.name || '?'
             ELSE '-' END AS target
           FROM calls c
           LEFT JOIN symbols s ON s.id = c.callee_symbol_id
           LEFT JOIN symbols r ON r.id = c.receiver_symbol_id
           WHERE c.file_path = '{file}' ORDER BY c.id)"
    ))
}

fn write_shop(project: &Project) {
    for (path, text) in SHOP {
        project.write(path, text);
    }
}

#[test]
fn a_method_of_java_is_found_by_the_types_that_are_written() {
    let project = Project::empty();
    write_shop(&project);
    let file = |number: usize| format!("use/Use{number}.java");
    for (number, (code, _)) in KNOWN.iter().enumerate() {
        let text = format!("package use;\nimport shop.*;\nclass Use{number} {{\n{code}\n}}\n");
        project.write(&file(number), &text);
    }
    project.run(Way::Update);
    let mut wrong = Vec::new();
    for (number, (code, expected)) in KNOWN.iter().enumerate() {
        let found = targets(&project, &file(number));
        if found != *expected {
            wrong.push(format!("{code}\n  expected {expected}, found {found}"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    let of_shop = "SELECT group_concat(s.file_path, ' ') FROM calls c
        JOIN symbols s ON s.id = c.callee_symbol_id WHERE c.callee_name = 'r.get'";
    assert_eq!(project.ask::<String>(of_shop), "other/Repo.java");
}

/// A static member needs no type in front of it after `import static`, and a type of the
/// own package counts before one of `import shop.*`.
#[test]
fn imports_and_packages_of_java_decide_what_a_name_means() {
    let project = Project::empty();
    write_shop(&project);
    let texts = [
        ("import static shop.Store.open;\nclass Use { void f() { open(); } }", "Store.open"),
        (
            "import static shop.Store.*;\nclass Use { void f() { open().save(); } }",
            "Store.save Store.open",
        ),
        ("import static org.lib.Tools.open;\nclass Use { void f() { open(); } }", "library"),
        ("import shop.Repo;\nclass Use { void f(Repo r) { r.get(); } }", "Repo.get"),
        ("import shop.*;\nimport other.*;\nclass Use { void f(Repo r) { r.get(); } }", "-"),
        (
            "import other.*;\nclass Use { void f(Repo r) { r.get(); } }\nclass Repo { void put() {} }",
            "-",
        ),
    ];
    for (text, expected) in texts {
        project.write("use/Use.java", &format!("package use;\n{text}\n"));
        project.run(Way::Update);
        project.assert_is_like_new(text);
        assert_eq!(targets(&project, "use/Use.java"), expected, "{text}");
    }
}
