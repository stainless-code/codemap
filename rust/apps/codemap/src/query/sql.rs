//! Looks at SQL without running it.

use std::sync::LazyLock;

use regex::Regex;

const READS: [&str; 5] = ["SELECT", "WITH", "VALUES", "EXPLAIN", "PRAGMA"];
const JOIN_WORDS: [&str; 7] = ["NATURAL", "LEFT", "RIGHT", "FULL", "INNER", "OUTER", "CROSS"];
const FROM_ENDS: [&str; 12] = [
    "SELECT",
    "WITH",
    "VALUES",
    "WHERE",
    "GROUP",
    "HAVING",
    "WINDOW",
    "ORDER",
    "LIMIT",
    "UNION",
    "EXCEPT",
    "INTERSECT",
];

/// One statement that reads.
pub(super) fn check(sql: &str) -> Result<(), String> {
    let keyword = first_keyword(sql);
    if !keyword.as_deref().is_some_and(|keyword| READS.contains(&keyword)) {
        let start = keyword.as_deref().unwrap_or("This statement");
        return Err(format!(
            "{start} is not allowed in queries (ad-hoc SQL must start with SELECT, WITH, VALUES, EXPLAIN or PRAGMA)"
        ));
    }
    let tokens = tokens(sql);
    let mut statements = tokens.split(|token| *token == ";").filter(|part| !part.is_empty());
    if statements.nth(1).is_some() {
        return Err("Use `codemap query batch --stdin` or the `query_batch` tool to run multiple statements.".to_owned());
    }
    Ok(())
}

pub(super) fn first_keyword(sql: &str) -> Option<String> {
    let first = tokens(sql).into_iter().find(|token| *token != ";")?;
    let end = first.find(|c: char| !c.is_ascii_alphanumeric() && c != '_').unwrap_or(first.len());
    let is_word = first.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
    is_word.then(|| first[..end].to_ascii_uppercase())
}

/// Without comments.
fn tokens(sql: &str) -> Vec<&str> {
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?x) --[^\n]* | /\*(?s:.*?)(?:\*/|$)
             | '(?:''|[^'])*' | "(?:""|[^"])*" | `(?:``|[^`])*` | \[[^\]]*\]
             | [$:@][0-9A-Za-z_]+(?:::[0-9A-Za-z_]+)*(?:\([^)]*\))? | [0-9A-Za-z_]+ | ; | \S"#,
        )
        .expect("a valid pattern")
    });
    TOKEN
        .find_iter(sql)
        .map(|token| token.as_str())
        .filter(|token| !token.starts_with("--") && !token.starts_with("/*"))
        .collect()
}

/// The tables that a query reads, in lower case, without its own `WITH` names.
pub(super) fn sources(sql: &str) -> Vec<String> {
    let tokens = tokens(sql);
    let words: Vec<String> = tokens.iter().map(|token| token.to_uppercase()).collect();
    let own_names = names_of_with(&tokens, &words);
    let mut tables = Vec::new();
    // For each open bracket: whether a FROM is open, and whether a table comes next.
    let mut levels = vec![(false, false)];
    let mut at = 0;
    while let Some(word) = words.get(at) {
        let (is_in_from, expects_table) = *levels.last().expect("the outermost level stays");
        let level = levels.len() - 1;
        match &**word {
            "(" => {
                levels[level].1 = false;
                levels.push((expects_table, expects_table));
            }
            ")" if level > 0 => {
                levels.pop();
            }
            ")" => {}
            "FROM" if at == 0 || words[at - 1] != "DISTINCT" => levels[level] = (true, true),
            "JOIN" => levels[level].1 = true,
            "," if is_in_from => levels[level].1 = true,
            word if FROM_ENDS.contains(&word) => levels[level] = (false, false),
            word if JOIN_WORDS.contains(&word) => {}
            _ if expects_table => {
                levels[level].1 = false;
                let is_qualified = tokens.get(at + 1) == Some(&".");
                if is_qualified {
                    at += 2;
                }
                let table = plain_name(tokens.get(at).copied().unwrap_or_default());
                if is_qualified || !own_names.contains(&table) {
                    tables.push(table);
                }
            }
            _ => {}
        }
        at += 1;
    }
    tables
}

fn names_of_with(tokens: &[&str], words: &[String]) -> Vec<String> {
    let mut names = Vec::new();
    for at in 1..words.len() {
        let mut body = at + 1;
        for word in ["NOT", "MATERIALIZED"] {
            body += usize::from(words.get(body).is_some_and(|next| next == word));
        }
        if words[at] != "AS" || words.get(body).is_none_or(|next| next != "(") {
            continue;
        }
        let name = if words[at - 1] == ")" {
            words[..at].iter().rposition(|word| word == "(").and_then(|open| open.checked_sub(1))
        } else {
            Some(at - 1)
        };
        names.extend(name.map(|name| plain_name(tokens[name])));
    }
    names
}

fn plain_name(token: &str) -> String {
    let quotes = [('"', '"'), ('\'', '\''), ('`', '`'), ('[', ']')];
    let inner =
        quotes.iter().find_map(|(open, close)| token.strip_prefix(*open)?.strip_suffix(*close));
    inner.unwrap_or(token).to_lowercase()
}

/// Whether the answer may depend on `file_churn`, or on `meta`, which says what
/// that is made of.
pub(super) fn reads_churn(sql: &str) -> bool {
    static CHURN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)churn|\bmeta\b").expect("a valid pattern"));
    CHURN.is_match(sql)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_one_statement_that_reads() {
        for sql in ["SELECT 1;", "-- a\n/* b */ with x AS (SELECT 1) SELECT * FROM x", "PRAGMA a"] {
            assert_eq!(check(sql), Ok(()), "{sql}");
        }
        assert!(check("DELETE FROM files").unwrap_err().starts_with("DELETE is not allowed"));
        assert!(check("").unwrap_err().starts_with("This statement is not allowed"));
        assert!(check("SELECT ';'; SELECT 2").unwrap_err().starts_with("Use `codemap query batch"));
    }

    #[test]
    fn finds_the_tables_of_a_query() {
        assert_eq!(
            sources(
                "WITH own(a) AS (SELECT 1 FROM Files) SELECT x IS DISTINCT FROM y FROM own
                 LEFT JOIN \"symbols\" s ON 1, (SELECT * FROM main.calls) WHERE z IN (SELECT b FROM exports)"
            ),
            ["files", "symbols", "calls", "exports"]
        );
    }
}
