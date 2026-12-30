//! The expected tokens come from the TypeScript version, which is tested with
//! the same code in `src/clone-cases.test.ts`.

use codemap_js::Allocator;
use serde::Deserialize;

#[derive(Deserialize)]
struct Case {
    path: String,
    source: String,
    is: Tokens,
}

#[derive(Debug, Deserialize, PartialEq)]
struct Tokens {
    tokens: Vec<String>,
    lines: Vec<u32>,
}

#[test]
fn finds_the_tokens_of_the_typescript_version() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("clone-tokens.json")).unwrap();
    for Case { path, source, is: expected } in cases {
        let arena = Allocator::new();
        let (_, found) = codemap_js::extract_with_clone_tokens(&arena, &source, &path);
        let is = Tokens {
            tokens: serde_json::from_str(&found.tokens).unwrap(),
            lines: serde_json::from_str(&found.lines).unwrap(),
        };
        assert_eq!(is.tokens.len(), found.count as usize, "{path}");
        assert_eq!(is, expected, "{path}: {source}");
    }
}

/// Deeper than the stack of a test allows. If it overflows, the process ends.
#[test]
fn reads_code_that_is_nested_deeply() {
    const DEPTH: usize = 3_000;
    for (path, before, open, inside, close) in [
        ("a.ts", "x", "()", ";", ""),
        ("a.ts", "x", ".y", ";", ""),
        ("a.ts", "", "new ", "z", ""),
        ("a.ts", "", "!", "z", ""),
        ("a.ts", "", "x => ", "z", ""),
        ("a.ts", "", "x ? y : ", "z", ""),
        ("a.ts", "", "if (x) ", "z", ""),
        ("a.ts", "let a: ", "keyof ", "z", ""),
        ("a.ts", "", "a = ", "z", ""),
        ("a.ts", "", "x + ", "z", ""),
        ("a.ts", "", "[", "z", "]"),
        ("a.ts", "", "{", "z", "}"),
        ("a.ts", "", "() => {", "z", "}"),
        ("a.tsx", "", "<a>", "z", "</a>"),
        ("a.ts", "", "`${", "z", "}`"),
        ("a.ts", "", "(class { a = ", "z", "})"),
        ("a.ts", "", "(function () { ", "z", "})()"),
    ] {
        let source = [before, &open.repeat(DEPTH), inside, &close.repeat(DEPTH)].concat();
        let (_, tokens) = codemap_js::extract_with_clone_tokens(&Allocator::new(), &source, path);
        assert!(tokens.count as usize > DEPTH || open == "{", "{open}");
    }
}

/// Whoever reads the tokens relies on it.
#[test]
fn no_token_has_a_quote_or_a_backslash() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("clone-tokens.json")).unwrap();
    let all = cases.iter().flat_map(|case| &case.is.tokens);
    assert_eq!(all.filter(|token| token.contains(['"', '\\'])).count(), 0);
}
