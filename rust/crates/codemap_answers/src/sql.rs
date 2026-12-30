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
pub fn check(sql: &str) -> Result<(), String> {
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

pub fn first_keyword(sql: &str) -> Option<String> {
    let first = tokens(sql).into_iter().find(|token| *token != ";")?;
    let end = first.find(|c: char| !c.is_ascii_alphanumeric() && c != '_').unwrap_or(first.len());
    let is_word = first.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
    is_word.then(|| first[..end].to_ascii_uppercase())
}

/// Without comments.
pub fn tokens(sql: &str) -> Vec<&str> {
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

/// A table that a query reads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    /// In lower case.
    pub table: String,
    /// Rows come without it too, as with a `LEFT JOIN`.
    pub is_optional: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Next {
    Table,
    OptionalTable,
}

/// What an open bracket has around it.
#[derive(Clone, Copy, Default)]
struct Level {
    /// Where the sources of its last `FROM` start.
    clause_start: usize,
    is_in_from: bool,
    is_optional: bool,
    /// Whether the next word is a table.
    next: Option<Next>,
}

/// The tables that a query reads, without its own `WITH` names.
pub fn sources(sql: &str) -> Vec<Source> {
    let tokens = tokens(sql);
    let words: Vec<String> = tokens.iter().map(|token| token.to_uppercase()).collect();
    let own_names = names_of_with(&tokens, &words);
    let mut sources: Vec<Source> = Vec::new();
    let mut outer: Vec<Level> = Vec::new();
    let mut level = Level::default();
    let mut at = 0;
    while let Some(word) = words.get(at) {
        match &**word {
            "(" => {
                let inner = Level {
                    clause_start: sources.len(),
                    is_in_from: level.next.is_some(),
                    is_optional: level.is_optional || level.next == Some(Next::OptionalTable),
                    next: level.next.map(|_| Next::Table),
                };
                level.next = None;
                outer.push(level);
                level = inner;
            }
            ")" => {
                if let Some(around) = outer.pop() {
                    level = around;
                }
            }
            "FROM" if at == 0 || words[at - 1] != "DISTINCT" => {
                level.clause_start = sources.len();
                level.is_in_from = true;
                level.next = Some(Next::Table);
            }
            "JOIN" => {
                let kinds =
                    words[..at].iter().rev().take_while(|word| JOIN_WORDS.contains(&&***word));
                let kinds: Vec<&String> = kinds.collect();
                let has = |kind: &str| kinds.iter().any(|word| *word == kind);
                if has("RIGHT") || has("FULL") {
                    sources[level.clause_start..]
                        .iter_mut()
                        .for_each(|source| source.is_optional = true);
                }
                let is_optional = has("LEFT") || has("FULL");
                level.next = Some(if is_optional { Next::OptionalTable } else { Next::Table });
            }
            "," if level.is_in_from => level.next = Some(Next::Table),
            word if FROM_ENDS.contains(&word) => {
                level.is_in_from = false;
                level.next = None;
            }
            word if level.next.is_some() && !JOIN_WORDS.contains(&word) => {
                let is_optional = level.is_optional || level.next == Some(Next::OptionalTable);
                level.next = None;
                let is_qualified = tokens.get(at + 1) == Some(&".");
                if is_qualified {
                    at += 2;
                }
                let table = plain_name(tokens.get(at).copied().unwrap_or_default());
                if is_qualified || !own_names.contains(&table) {
                    sources.push(Source { table, is_optional });
                }
            }
            _ => {}
        }
        at += 1;
    }
    sources
}

pub fn reads(sql: &str, table: &str) -> bool {
    sql.to_lowercase().contains(table) && sources(sql).iter().any(|source| source.table == table)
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
pub fn reads_churn(sql: &str) -> bool {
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
        let found = |sql: &str| -> Vec<String> {
            let name = |source: Source| source.table + if source.is_optional { "?" } else { "" };
            sources(sql).into_iter().map(name).collect()
        };
        assert_eq!(
            found(
                "WITH own(a) AS (SELECT 1 FROM Files) SELECT x IS DISTINCT FROM y FROM own
                 LEFT JOIN \"symbols\" s ON 1, (SELECT * FROM main.calls) WHERE z IN (SELECT b FROM exports)"
            ),
            ["files", "symbols?", "calls", "exports"]
        );
        assert_eq!(found("SELECT * FROM a FULL JOIN b"), ["a?", "b?"]);
        assert_eq!(found("SELECT * FROM a LEFT JOIN (b JOIN c) JOIN d"), ["a", "b?", "c?", "d"]);
        assert_eq!(found("SELECT (SELECT 1 FROM a) FROM b RIGHT JOIN c"), ["a", "b?", "c"]);
    }
}
