//! Whether a query compares names with one exact value. After `LIKE`, or with
//! `upper(name)`, nobody knows which names it means.

use std::sync::LazyLock;

use codemap_answers::sql;
use regex::{Captures, Regex};

use crate::graph::NAMED;

const COMPARES: [&str; 7] = ["LIKE", "GLOB", "MATCH", "REGEXP", "BETWEEN", "IN", "IS"];
const ENDS_EXPRESSION: [&str; 20] = [
    "FROM", "WHERE", "SELECT", "AND", "OR", "ON", "JOIN", "USING", "GROUP", "ORDER", "HAVING",
    "LIMIT", "AS", "UNION", "THEN", "WHEN", "ELSE", "END", "SET", "ASC",
];

pub(crate) fn are_names_compared_exactly(query: &str) -> bool {
    let without_members = without_member_checks(query);
    let columns = std::iter::once(("symbols", "name", false)).chain(NAMED);
    columns.filter(|(table, ..)| sql::reads(query, table)).all(|(_, column, can_have_object)| {
        let query = if can_have_object { &without_members } else { query };
        let tokens = sql::tokens(query);
        (0..tokens.len())
            .filter(|&at| is_column(&tokens, at, column))
            .all(|at| is_compared_exactly(&tokens, at))
    })
}

/// `substr(callee_name, -length(name) - 1) = '.' || name` finds exactly
/// `object.name`.
fn without_member_checks(query: &str) -> String {
    static CHECK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix) substr\(\s* (?:\w+\.)?(?:callee_name|component_name) \s*,
              \s* -length\( ((?:\w+\.)?\w+) \) \s*-\s*1 \s*\)
              \s*=\s* '\.' \s*\|\|\s* ((?:\w+\.)?\w+)",
        )
        .expect("a valid pattern")
    });
    let checked = CHECK.replace_all(query, |check: &Captures| {
        if check[1] == check[2] { "0".to_owned() } else { check[0].to_owned() }
    });
    checked.into_owned()
}

fn is_column(tokens: &[&str], at: usize, column: &str) -> bool {
    let name = tokens[at].trim_matches(['"', '`', '[', ']']);
    // As `calls` in `calls.name`.
    let is_table = tokens.get(at + 1) == Some(&".");
    name.eq_ignore_ascii_case(column) && !is_table
}

/// Reads on from a column to what it is compared with, or to the end of the
/// expression.
fn is_compared_exactly(tokens: &[&str], at: usize) -> bool {
    let around = brackets_around(&tokens[..at]);
    let mut depth = 0;
    let mut is_expression = false;
    let mut at = at + 1;
    while let Some(token) = tokens.get(at) {
        let word = token.to_ascii_uppercase();
        let is_not = word == "NOT";
        let next = tokens.get(at + 1).map_or_else(String::new, |next| next.to_ascii_uppercase());
        let ends = ENDS_EXPRESSION.contains(&&*word) || word == "DESC";
        if word == ";" || depth == 0 && (ends || word == "," && !around.is_inside) {
            return true;
        }
        if matches!(&*word, "=" | "<" | ">")
            || word == "!" && next == "="
            || COMPARES.contains(&&*word)
            || is_not && COMPARES.contains(&&*next)
        {
            let value = &tokens[at + 1..];
            let is_equal = word == "=";
            if is_expression {
                // `instr(text, name) = 0` checks something else about a row.
                // `instr(name, 'x') = 0` checks the name.
                let is_with_value = matches!(value, [first, ..] if first.starts_with(['?', '\'']));
                return is_equal && !is_with_value && around.is_later_argument;
            }
            return is_equal && is_one_value(value) || word == "IN" && is_list_of_values(value);
        }
        match &*word {
            "(" => depth += 1,
            ")" if depth > 0 => depth -= 1,
            _ => {}
        }
        is_expression = true;
        at += 1;
    }
    true
}

#[derive(Default)]
struct Around {
    is_inside: bool,
    /// Something and a `,` are before it in the same brackets.
    is_later_argument: bool,
}

fn brackets_around(before: &[&str]) -> Around {
    let mut depth = 0;
    let mut is_later_argument = false;
    for token in before.iter().rev() {
        match *token {
            ")" => depth += 1,
            "(" if depth == 0 => return Around { is_inside: true, is_later_argument },
            "(" => depth -= 1,
            "," if depth == 0 => is_later_argument = true,
            _ => {}
        }
    }
    Around::default()
}

/// Not a group, a subquery or the result of a function.
fn is_one_value(tokens: &[&str]) -> bool {
    let is_name = |token: &str| token.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
    !matches!(tokens, ["(", ..]) && !matches!(tokens, [name, "(", ..] if is_name(name))
}

fn is_list_of_values(tokens: &[&str]) -> bool {
    let [open, rest @ ..] = tokens else { return false };
    let Some(end) = rest.iter().position(|token| *token == ")") else { return false };
    let is_value = |item: &[&str]| match item {
        ["?"] => true,
        ["?", number] => number.bytes().all(|byte| byte.is_ascii_digit()),
        _ => false,
    };
    *open == "(" && rest[..end].split(|token| *token == ",").all(is_value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_exact_names_from_patterns() {
        let is_exact = |condition: &str| {
            are_names_compared_exactly(&format!(
                "SELECT name, file_path FROM calls WHERE {condition}"
            ))
        };
        for condition in [
            "callee_name = ?",
            "calls.\"callee_name\" = ?1 AND line > 1",
            "callee_name IN (?1, ?2)",
            "callee_name IN (?)",
            "(callee_name = p.name OR substr(callee_name, -length(p.name) - 1) = '.' || p.name)",
            "instr(path, callee_name) = other ORDER BY callee_name DESC",
            "file_path LIKE '%callee_name LIKE%'",
        ] {
            assert!(is_exact(condition), "{condition}");
        }
        for condition in [
            "callee_name LIKE ?",
            "callee_name COLLATE NOCASE LIKE ?",
            "callee_name NOT IN (?)",
            "callee_name IN (SELECT name FROM other)",
            "callee_name <> ?",
            "callee_name != ?",
            "callee_name = (SELECT ?)",
            "callee_name = upper(?)",
            "upper(callee_name) = ?",
            "[callee_name] GLOB ?",
            "instr(callee_name, 'x') = 0",
            "substr(callee_name, -length(a) - 1) = '.' || b",
        ] {
            assert!(!is_exact(condition), "{condition}");
        }
    }
}
