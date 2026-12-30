use std::{env, fs};

use serde_json::Value;

use super::*;

/// Lines and what JavaScript finds in them. `src/search-cases.test.ts` checks
/// them with the TypeScript version.
const CASES: &str = include_str!("../../../tests/cases/patterns.jsonl");

fn request(case: &Value) -> Request {
    let is = |option: &str| case[option] == true;
    Request {
        texts: vec![case["text"].as_str().unwrap().to_owned()],
        regex: is("regex"),
        ignore_case: is("ignoreCase"),
        whole_word: is("wholeWord"),
        ..Request::default()
    }
}

/// `null` for no match, `"refused"` for an expression that isn't valid.
fn found(case: &Value) -> Value {
    let Ok(pattern) = Pattern::new(&request(case)) else { return "refused".into() };
    // The line in the middle of a file, so that the first look is tested too.
    let line = case["line"].as_str().unwrap();
    let text = format!("\n{line}\r\n\n");
    let Ok(found) = pattern.matches(&text, &Clock::start()) else {
        return "too slow".into();
    };
    let on_line = found.into_iter().find(|found| found.index == 1);
    assert_eq!(
        on_line.as_ref().map(|found| found.place.clone()),
        pattern.find(line, &Clock::start()).unwrap(),
        "the first look leaves this line out: {case}"
    );
    on_line.map_or(Value::Null, |found| {
        let start = codemap_text::js::utf16_len(&line[..found.place.start]);
        let end = codemap_text::js::utf16_len(&line[..found.place.end]);
        vec![start, end].into()
    })
}

/// `PATTERNS=<file>` tests other cases instead, for a longer run.
#[test]
fn finds_the_same_as_javascript() {
    let cases = env::var("PATTERNS")
        .map_or_else(|_| CASES.to_owned(), |file| fs::read_to_string(file).unwrap());
    let mut wrong = Vec::new();
    for case in cases.split('\n').filter(|case| !case.is_empty()) {
        let case: Value = serde_json::from_str(case).unwrap();
        let found = found(&case);
        if found != case["found"] {
            wrong.push(format!("{case}\n  but it was {found}"));
        }
    }
    let shown = wrong.iter().take(20).cloned().collect::<Vec<_>>().join("\n");
    assert!(wrong.is_empty(), "{} are different:\n{shown}", wrong.len());
}

#[test]
fn stops_when_the_time_is_up() {
    let texts = vec![r"(\w+HIT)\1".to_owned()];
    let pattern = Pattern::new(&Request { texts, regex: true, ..Request::default() }).unwrap();
    let line = "a".repeat(200_000) + "HIT";
    assert!(pattern.count_lines(&line, &Clock::start()).is_err());
}

#[test]
fn never_goes_back_where_it_needn_t() {
    let texts = vec![r"(a+)+$".to_owned(), r"(\w+HIT)".to_owned()];
    let pattern = Pattern::new(&Request { texts, regex: true, ..Request::default() }).unwrap();
    let line = "a".repeat(100_000) + "!";
    assert_eq!(pattern.count_lines(&line, &Clock::start()), Ok(0));
}

#[test]
fn reads_to_the_end_of_a_long_line_only_once() {
    let line = "ex".repeat(300_000) + ";";
    for expression in ["e(?!.*;)", "e(?=.*;)y", "e(?=.*!)"] {
        let texts = vec![expression.to_owned()];
        let pattern = Pattern::new(&Request { texts, regex: true, ..Request::default() }).unwrap();
        assert_eq!(pattern.count_lines(&line, &Clock::start()), Ok(0), "{expression}");
    }
}

#[test]
fn counts_each_line_once() {
    for (text, expression, lines) in [
        ("a\nHIT", "$", 2),
        ("a\nHIT\n", "$", 2),
        ("a\r\n\r\nb", "^$", 1),
        ("", "^", 0),
        ("\n", "^", 1),
        ("a", "a*", 1),
    ] {
        let request =
            Request { texts: vec![expression.to_owned()], regex: true, ..Request::default() };
        let pattern = Pattern::new(&request).unwrap();
        assert_eq!(pattern.count_lines(text, &Clock::start()), Ok(lines), "{expression} {text:?}");
    }
}
