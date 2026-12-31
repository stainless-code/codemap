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
