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
        let found = codemap_js::extract(&arena, &source, &path, true).clone_tokens.unwrap();
        let is = Tokens {
            tokens: serde_json::from_str(&found.tokens).unwrap(),
            lines: serde_json::from_str(&found.lines).unwrap(),
        };
        assert_eq!(is.tokens.len(), found.count as usize, "{path}");
        assert_eq!(is, expected, "{path}: {source}");
    }
}

#[test]
fn tokens_are_only_there_if_they_are_wanted() {
    let arena = Allocator::new();
    assert!(codemap_js::extract(&arena, "const a = 1;", "a.ts", false).clone_tokens.is_none());
}

/// Whoever reads the tokens relies on it.
#[test]
fn no_token_has_a_quote_or_a_backslash() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("clone-tokens.json")).unwrap();
    let all = cases.iter().flat_map(|case| &case.is.tokens);
    assert_eq!(all.filter(|token| token.contains(['"', '\\'])).count(), 0);
}
