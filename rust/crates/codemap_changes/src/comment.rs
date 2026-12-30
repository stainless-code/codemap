//! Markdown that fits into a comment on GitHub, and in which no name of a
//! project can do anything.

use codemap_text::js;
use regex::Regex;
use std::sync::LazyLock;

/// GitHub refuses a comment with more than 65,536 characters ("Body is too
/// long"). The lines that the GitHub Action puts above the report count too.
const MAX_LENGTH: usize = 65_536 - 512;
const MAX_ROWS: usize = 50;

/// The first part is a heading.
pub(crate) type Parts = Vec<Part>;

pub(crate) enum Part {
    Text(String),
    Rows(Rows),
}

/// Lines of which some can be left out, and what lists all of them.
pub(crate) struct Rows {
    pub(crate) lines: Vec<String>,
    pub(crate) total: usize,
    pub(crate) command: Option<String>,
}

impl From<String> for Part {
    fn from(text: String) -> Self {
        Self::Text(text)
    }
}

impl From<&str> for Part {
    fn from(text: &str) -> Self {
        Self::Text(text.to_owned())
    }
}

pub(crate) fn first_rows<T>(
    rows: &[T],
    describe: impl Fn(&T) -> String,
    command: Option<&str>,
) -> Part {
    Part::Rows(Rows {
        lines: rows.iter().take(MAX_ROWS).map(|row| format!("- {}", describe(row))).collect(),
        total: rows.len(),
        command: command.map(str::to_owned),
    })
}

/// Leaves out rows until it fits.
pub(crate) fn fit(parts: &[Part], command: Option<&str>) -> String {
    let render = |room: Option<usize>| {
        let mut lines: Vec<String> = Vec::new();
        for part in parts {
            match part {
                Part::Text(text) => lines.push(text.clone()),
                Part::Rows(rows) => lines.extend(rows.fill(room)),
            }
        }
        js::trim(&lines.join("\n")).to_owned()
    };
    let whole = render(None);
    if length(&whole) <= MAX_LENGTH {
        return whole;
    }
    let mut comment = render(Some(0));
    if length(&comment) > MAX_LENGTH {
        let heading = match parts.first() {
            Some(Part::Text(heading)) => heading,
            _ => "",
        };
        let hint = command.map_or_else(String::new, |command| format!(" {}.", lists_all(command)));
        return format!(
            "{heading}\n\nThe rest is too long for a comment, even without rows.{hint}"
        );
    }
    let (mut fitting, mut too_large) = (0, MAX_LENGTH + 1);
    while too_large - fitting > 1 {
        let room = usize::midpoint(fitting, too_large);
        let longer = render(Some(room));
        if length(&longer) > MAX_LENGTH {
            too_large = room;
        } else {
            fitting = room;
            comment = longer;
        }
    }
    comment
}

/// GitHub counts like JavaScript.
fn length(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

impl Rows {
    /// As many lines as there is `room` for, and how many are missing.
    fn fill(&self, room: Option<usize>) -> Vec<String> {
        let mut used = 0;
        let mut shown: Vec<String> = self
            .lines
            .iter()
            .take_while(|line| {
                used += length(line) + 1;
                room.is_none_or(|room| used <= room)
            })
            .cloned()
            .collect();
        let left = self.total - shown.len();
        if left > 0 {
            let command = self.command.as_deref();
            let hint =
                command.map_or_else(String::new, |command| format!(": {}", lists_all(command)));
            shown.push(format!("- … and {left} more{hint}"));
        }
        shown
    }
}

fn lists_all(command: &str) -> String {
    format!("{} with the same options lists all", code(command))
}

/// A code span with exactly this text. Characters that nobody sees become `\u{fffd}`.
pub(crate) fn code(text: &str) -> String {
    static UNPRINTABLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]").expect("a valid pattern"));
    let printable = UNPRINTABLE.replace_all(text, "\u{fffd}");
    let printable = if printable.is_empty() { " ".into() } else { printable };
    let longest = printable.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(longest + 1);
    let is_padded = printable.starts_with([' ', '`']) || printable.ends_with([' ', '`']);
    let padding = if is_padded && !js::trim(&printable).is_empty() { " " } else { "" };
    format!("{fence}{padding}{printable}{padding}{fence}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_span_holds_any_text() {
        for (text, span) in [
            ("a", "`a`"),
            ("a`b", "``a`b``"),
            ("`a``", "``` `a`` ```"),
            (" a", "`  a `"),
            (" ", "` `"),
            ("", "` `"),
            ("a\nb\u{202e}", "`a\u{fffd}b\u{fffd}`"),
        ] {
            assert_eq!(code(text), span, "{text:?}");
        }
    }

    fn rows(count: usize, line: &str) -> Part {
        Part::Rows(Rows {
            lines: vec![line.to_owned(); count],
            total: count,
            command: Some("codemap changes".to_owned()),
        })
    }

    #[test]
    fn a_comment_that_is_too_long_loses_rows() {
        let line = "é".repeat(1000);
        let parts = [Part::from("## Title"), rows(100, &line)];
        let comment = fit(&parts, None);
        assert!(length(&comment) <= MAX_LENGTH);
        assert!(
            comment.ends_with("- … and 36 more: `codemap changes` with the same options lists all"),
            "{}",
            &comment[comment.len() - 90..]
        );
        assert_eq!(fit(&[Part::from("## Title"), rows(2, "- a")], None), "## Title\n- a\n- a");
    }

    #[test]
    fn a_comment_that_never_fits_says_so() {
        let parts = [Part::from("## Title"), Part::from("a".repeat(70_000))];
        assert_eq!(
            fit(&parts, Some("codemap gate")),
            "## Title\n\nThe rest is too long for a comment, even without rows. `codemap gate` with the same options lists all."
        );
    }
}
