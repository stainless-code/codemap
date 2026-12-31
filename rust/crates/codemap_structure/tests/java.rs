//! What a small file in Java becomes. Whole projects are in `scripts/known-answers/java`.

mod found;

use codemap_db::rows::Table;
use codemap_structure::Language;
use found::Found;

const STORE: &str = r#"package com.example;

import java.util.List;

/**
 * Keeps things.
 *
 * @param <K> their keys
 */
@Service
@Deprecated(since = "2")
public final class Store<K extends Comparable<K>> implements Closeable {
    public static final int LIMIT = 3;
    private final List<Map.Entry<K, String>> items, others;

    // not about the constructor
    Store(int size) {
        this(size, true);
        super.open();
    }

    /** Adds. */
    @Override
    public <T> boolean add(final K key, @Nullable String... values) throws IOException {
        for (String value : values) {
            if (value != null && values.length > 0) {
                items.add(new Pair<>(key, value));
            } else {
                throw new Problem.Empty("a \"text\"");
            }
        }
        return this.items.stream().map(one -> one.value()).anyMatch(Objects::nonNull);
    }

    interface Reader {
        int read(byte[] bytes);
        private void close() {}
    }

    enum Mode {
        /** Quick. */
        FAST(1) {
            @Override int cost() { return 0; }
        },
        SLOW;
        int cost() { return 1; }
    }

    record Pair<A>(A key, String... rest) {
        Pair {
            check(key);
        }
    }

    @interface Marked {
        String value() default "";
    }
}
"#;

fn found(source: &str) -> Found {
    Found::of(Language::Java, source)
}

#[test]
fn symbols_with_their_places() {
    let columns = ["kind", "parent_name", "name", "line_start", "line_end", "is_exported"];
    let expected = [
        "class - Store 10 58 1",
        "property Store LIMIT 13 13 1",
        "property Store items 14 14 0",
        "property Store others 14 14 0",
        "method Store Store 17 20 0",
        "method Store add 23 33 1",
        "interface Store Reader 35 38 0",
        "method Reader read 36 36 1",
        "method Reader close 37 37 0",
        "enum Store Mode 40 47 0",
        "property Mode FAST 42 44 1",
        "method FAST cost 43 43 0",
        "property Mode SLOW 45 45 1",
        "method Mode cost 46 46 0",
        "record Store Pair 49 53 0",
        "property Pair key 49 49 1",
        "property Pair rest 49 49 1",
        "method Pair Pair 50 52 0",
        "interface Store Marked 55 57 0",
        "method Marked value 56 56 1",
    ];
    assert_eq!(found(STORE).rows(Table::Symbols, columns), expected);
}

#[test]
fn signatures_are_without_annotations() {
    let signatures = found(STORE).rows(Table::Symbols, ["signature"]);
    let expected = [
        "public final class Store<K extends Comparable<K>> implements Closeable",
        "public static final int LIMIT",
        "private final List<Map.Entry<K, String>> items",
        "private final List<Map.Entry<K, String>> others",
        "Store(int size)",
        "public <T> boolean add(final K key, @Nullable String... values) throws IOException",
        "interface Reader",
        "int read(byte[] bytes)",
        "private void close()",
        "enum Mode",
        "FAST(1)",
        "int cost()",
        "SLOW",
        "int cost()",
        "record Pair<A>(A key, String... rest)",
        "A key",
        "String... rest",
        "Pair",
        "@interface Marked",
        "String value() default \"\"",
    ];
    assert_eq!(signatures, expected);
}

#[test]
fn only_a_javadoc_belongs_to_what_follows() {
    let docs = found(STORE).rows(Table::Symbols, ["name", "doc_comment"]);
    let with_text: Vec<_> = docs.iter().filter(|doc| !doc.ends_with(" -")).collect();
    let expected = ["Store Keeps things.\n\n@param <K> their keys", "add Adds.", "FAST Quick."];
    assert_eq!(with_text, expected);
}

#[test]
fn parameters_with_their_types() {
    let columns = ["owner_name", "name", "position", "type_text", "is_rest"];
    let expected =
        ["Store size 0 int 0", "add key 0 K 0", "add values 1 String 1", "read bytes 0 byte[] 0"];
    assert_eq!(found(STORE).rows(Table::FunctionParams, columns), expected);
}

#[test]
fn a_short_constructor_has_the_parameters_of_its_record() {
    let counts = found(STORE).rows(Table::Symbols, ["name", "param_count"]);
    assert!(counts.contains(&"Pair 2".to_owned()), "{counts:?}");
    assert!(counts.contains(&"add 2".to_owned()), "{counts:?}");
}

/// By name only: what is called stays open.
#[test]
fn calls_have_the_names_that_are_written() {
    let columns = ["caller_scope", "callee_name", "line_start", "args_count", "is_method_call"];
    let expected = [
        "Store.Store super.open 19 0 1",
        "Store.add items.add 27 1 1",
        "Store.add Pair 27 2 0",
        "Store.add Problem.Empty 29 1 0",
        "Store.add map().anyMatch 32 1 1",
        "Store.add stream().map 32 1 1",
        "Store.add this.items.stream 32 0 1",
        "Store.add one.value 32 0 1",
        "Store.Pair.Pair check 51 1 0",
    ];
    assert_eq!(found(STORE).rows(Table::Calls, columns), expected);
}

#[test]
fn numbers_of_functions() {
    for (body, complexity, cognitive, nesting) in [
        ("f(); f();", 1, 0, 0),
        ("if (a) {} else if (b) {} else {}", 3, 3, 1),
        ("while (true) { if (a) {} }", 3, 3, 2),
        ("for (int i = 0; i < 3; i++) { do {} while (a); }", 3, 3, 2),
        ("switch (a) { case 1, 2: case 3: break; default: }", 3, 1, 1),
        (
            "int b = switch (a) { case A -> 1; case Point(int x) when x > 0 -> 2; default -> 3; };",
            3,
            1,
            1,
        ),
        ("try { f(); } catch (A | B e) { if (a) {} } finally {}", 3, 3, 2),
        ("return a ? 1 : b ? 2 : 3;", 3, 3, 2),
        ("return a && b && c || d;", 4, 2, 0),
        ("return a && (b && c);", 3, 1, 0),
        ("return a && !(b && c);", 3, 2, 0),
        ("return (a && b) == (c && d);", 3, 2, 0),
        ("outer: for (;;) { continue outer; }", 2, 2, 1),
        ("run(() -> { if (a) {} });", 2, 2, 2),
        ("run(new Job() { void go() { if (a) {} } });", 2, 2, 2),
    ] {
        let source = format!("class A {{\nvoid f() {{\n{body}\n}}\n}}\n");
        let columns = ["complexity", "cognitive_complexity", "nesting_depth"];
        let numbers = found(&source).rows(Table::Symbols, columns);
        assert_eq!(numbers[1], format!("{complexity} {cognitive} {nesting}"), "{body}");
    }
}

/// The class around it has no name, so it belongs to the function.
#[test]
fn a_method_of_a_class_without_a_name() {
    let source =
        "class A {\n  void f() {\n    run(new Job() {\n      void go() {}\n    });\n  }\n}\n";
    let symbols = found(source).rows(Table::Symbols, ["parent_name", "name"]);
    assert_eq!(symbols, ["- A", "A f", "f go"]);
}

#[test]
fn a_file_with_a_mistake_keeps_the_rest() {
    let source = "class A {\n  int a() { return 1; }\n  int b( { return 2; }\n\n\n  int c() { return 3; }\n}\n";
    let found = found(source);
    let names = found.rows(Table::Symbols, ["name"]);
    assert!(["A", "a", "c"].iter().all(|name| names.contains(&(*name).to_owned())), "{names:?}");
    let errors = found.rows(Table::ParseErrors, ["line", "line_end"]);
    assert_eq!(errors, ["3 3"]);
    assert!(found.failure.is_some());
}

/// `Object @Nullable ... rest` is new in the language, and the grammar doesn't know it.
#[test]
fn a_part_that_the_grammar_does_not_know_counts_once() {
    let source =
        "class A {\n  void f(String a, Object @Nullable ... rest) {\n  }\n  void g() {}\n}\n";
    let found = found(source);
    let names = found.rows(Table::Symbols, ["name"]);
    assert_eq!(names, ["A", "f", "g"]);
    assert_eq!(found.rows(Table::ParseErrors, ["line"]).len(), 1);
}

#[test]
fn functions_with_the_same_structure_have_the_same_hash() {
    let hashes = |body: &str| {
        let source = format!("class A {{\nint f() {{\n{body}\n}}\n}}\n");
        found(&source).rows(Table::Symbols, ["body_hash"])[1].clone()
    };
    let first = hashes("int a = 1;\nreturn call(a, \"x\"); // why");
    assert_eq!(first, hashes("/* other */ int b = 22;\nreturn run(b, \"yy\");"));
    assert_ne!(first, hashes("int a = 1;\nreturn call(a, 2);"));
    assert_eq!(hashes("return 1;"), "-");
}

#[test]
fn tokens_and_notes() {
    let source =
        "class A { // TODO(anna): later\n  String todo = \"TODO: no\";\n  /* FIXME: now */\n}\n";
    let found = found(source);
    let tokens = found.clone_tokens.as_ref().unwrap();
    let names = tokens.tokens.matches("\"n:").count();
    assert_eq!(names, 3, "{}", tokens.tokens);
    assert!(tokens.tokens.ends_with("\"f:;\",\"/\"]"), "{}", tokens.tokens);
    assert_eq!(tokens.lines, "[1,1,1,2,2,2,2,2,4]");
    let notes: Vec<_> = found.markers.iter().map(|one| (&*one.kind, &*one.content)).collect();
    assert_eq!(notes, [("TODO", "anna: later"), ("FIXME", "now")]);
}

const LINKED: &str = r"package com.example.shop;

import java.util.*;
import com.example.Store;
import com.example.Store.Reader;
import static com.example.Limits.MAX;
import static com.example.Checks.*;

@Service(kind = Kind.FAST)
class Shop<T extends Item> extends Base<String> implements Map.Entry<T, Order>, com.other.Closer {
    private final Store store = Store.open(Limits.MAX);
    List<? extends Order[]> orders;

    <R> T first(R given, Order... rest) throws Problem {
        var found = (Part) rest[0];
        store.each(Printer::print);
        new Job<Order>() { };
        return Outer.Inner.CONSTANT.of(Order.class, T.class);
    }
}

interface Open extends Closer, Reader<Order> {}
";

#[test]
fn a_package_and_its_imports() {
    let found = found(LINKED);
    assert_eq!(found.rows(Table::Scopes, ["owner_symbol_name"])[0], "com.example.shop");
    let imports = found.rows(Table::Imports, ["source", "kind", "line_number"]);
    let expected = [
        "java.util.* import 3",
        "com.example.Store import 4",
        "com.example.Store.Reader import 5",
        "com.example.Limits.MAX import 6",
        "com.example.Checks.* import 7",
    ];
    assert_eq!(imports, expected);
    let names = found.rows(Table::ImportSpecifiers, ["imported_name", "local_name", "kind"]);
    let expected = [
        "* * namespace",
        "Store Store named",
        "Reader Reader named",
        "MAX MAX named",
        "* * namespace",
    ];
    assert_eq!(names, expected);
}

/// Not `T` and `R`, which are types of nobody, and no variables. With the methods that are
/// called on something.
#[test]
fn the_types_that_a_file_names() {
    let columns = ["name", "kind", "line_start"];
    let expected = [
        "Service type 9",
        "Kind value 9",
        "Item type 10",
        "Base type 10",
        "String type 10",
        "Map type 10",
        "Order type 10",
        "com.other.Closer type 10",
        "Store type 11",
        "open member 11",
        "Store value 11",
        "Limits value 11",
        "List type 12",
        "Order type 12",
        "Order type 14",
        "Problem type 14",
        "Part type 15",
        "each member 16",
        "print member 16",
        "Printer value 16",
        "Job type 17",
        "Order type 17",
        "of member 18",
        "Outer value 18",
        "Order type 18",
        "Closer type 22",
        "Reader type 22",
        "Order type 22",
    ];
    assert_eq!(found(LINKED).rows(Table::References, columns), expected);
}

#[test]
fn what_a_type_is_made_of() {
    let columns = ["child_name", "relation", "base_simple_name", "base_qualified_name"];
    let expected = [
        "Shop extends Base -",
        "Shop implements Entry Map.Entry",
        "Shop implements Closer com.other.Closer",
        "Open extends Closer -",
        "Open extends Reader -",
    ];
    assert_eq!(found(LINKED).rows(Table::TypeHeritage, columns), expected);
}

/// In the words of `docs/plans/written-types.md`.
#[test]
fn a_call_says_what_is_known_about_its_object() {
    for (code, expected) in [
        ("given.m();", r#""Store""#),
        ("repo.m();", r#"["repo"]"#),
        ("this.repo.m();", r#"["this",".repo"]"#),
        ("super.m();", r#"["super"]"#),
        ("Limits.m();", r#"["Limits"]"#),
        ("open().m();", r#"["open(0)"]"#),
        ("given.open(1).items[0].m();", r#"[{"type":"Store"},".open(1)",".items",".[]"]"#),
        ("new Job<Order>().m();", r#""Job""#),
        ("new Map.Entry<K, V>().m();", r#""Map.Entry""#),
        ("((Part) given).m();", r#""Part""#),
        (r#""text".m();"#, r#""String""#),
        ("Part a = x, b; b.m();", r#""Part""#),
        ("var a = given.open(); a.m();", r#"[{"type":"Store"},".open(0)"]"#),
        ("var a = new Part(); a.m();", r#""Part""#),
        ("Order[] all = x; all[0].m();", r#"[{"type":{"[]":"Order"}},".[]"]"#),
        ("rest[0].m();", r#"[{"type":{"[]":"Order"}},".[]"]"#),
        ("for (Order each : all) { each.m(); }", r#""Order""#),
        ("for (Order o = x; ; ) { o.m(); }", r#""Order""#),
        ("try (Reader in = x) { in.m(); } catch (Problem p) { }", r#""Reader""#),
        ("try { } catch (Problem p) { p.m(); }", r#""Problem""#),
        ("if (x instanceof Part part) { part.m(); }", r#""Part""#),
        ("run((Order o) -> o.m());", r#""Order""#),
        ("{ Part repo = x; } repo.m();", r#"["repo"]"#),
        // Nobody has written it.
        ("run(o -> o.m());", "null"),
        ("run((o, p) -> p.m());", "null"),
        ("T t = x; t.m();", "null"),
        ("int i = 1; i.m();", "null"),
        ("(a + b).m();", "null"),
        // In a class without a name, a method can be one of its base.
        ("new Part() { void g() { m(); } };", r#""Part""#),
        ("new Part() { void g() { m(); } void m() { } };", "null"),
        ("new Part() { void g() { this.m(); } };", "null"),
        ("new Part() { void g() { super.m(); } };", r#""Part""#),
        ("new Part() { Order repo; void g() { repo.m(); } };", r#""Order""#),
        ("new Part() { }.m();", r#""Part""#),
        ("new Part() { void m() { } }.m();", "null"),
        ("m();", "-"),
    ] {
        let source = format!(
            "class A<T> {{\n  Repo repo;\n  void f(final Store<T> given, Order... rest) {{\n    {code}\n  }}\n}}\n"
        );
        let calls = found(&source).rows(Table::Calls, ["callee_name", "receiver_type"]);
        let of_m: Vec<_> = calls
            .iter()
            .filter_map(|call| call.split_once(' '))
            .filter(|(name, _)| name.rsplit('.').next() == Some("m"))
            .collect();
        assert_eq!(of_m[0].1, expected, "{code}");
    }
}

#[test]
fn a_field_and_a_method_say_their_types() {
    let source = "class A<T> {\n  Map<K, V> map;\n  Order[] all;\n  int count;\n  T any;\n  List<Order> list() { return null; }\n  void run() {}\n}\nrecord B(Part part) {}\n";
    let expected = [
        "A -",
        "map \"Map\"",
        "all {\"[]\":\"Order\"}",
        "count -",
        "any -",
        "list \"List\"",
        "run -",
        "B -",
        "part \"Part\"",
    ];
    assert_eq!(found(source).rows(Table::Symbols, ["name", "value_type"]), expected);
}
