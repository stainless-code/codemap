//! Takes names out of an import statement on one line.

use std::ops::Range;

/// A name that the statement brings, in bytes of the line. `foo as bar` is one.
#[derive(Clone, Debug)]
pub(super) struct Specifier {
    pub(super) place: Range<usize>,
    pub(super) is_default: bool,
    pub(super) is_removed: bool,
}

const fn is_blank(c: char) -> bool {
    matches!(c, ' ' | '\t')
}

fn is_blank_text(text: &str) -> bool {
    text.chars().all(is_blank)
}

/// Nothing if the line isn't as expected. The names are in their order.
pub(super) fn without(line: &str, names: &[Specifier]) -> Option<String> {
    let (defaults, named): (Vec<_>, Vec<_>) = names.iter().partition(|name| name.is_default);
    let default = match defaults.as_slice() {
        [] => None,
        [default] => Some(*default),
        _ => return None,
    };
    let kept: Vec<_> = named.iter().filter(|name| !name.is_removed).collect();
    let mut out = line.to_owned();
    // From right to left, so the places in front stay where they are.
    if kept.len() < named.len() {
        let (first, last) = (named.first()?, named.last()?);
        let open = line[..first.place.start].rfind('{')?;
        let close = last.place.end + line[last.place.end..].find('}')?;
        if kept.is_empty() {
            let default = default.filter(|name| !name.is_removed)?;
            let comma = line[..open].rfind(',').filter(|comma| *comma >= default.place.end)?;
            if !is_blank_text(&line[default.place.end..comma])
                || !is_blank_text(&line[comma + 1..open])
            {
                return None;
            }
            let needs_space = line[close + 1..].chars().next().is_some_and(|next| !is_blank(next));
            out.replace_range(comma..=close, if needs_space { " " } else { "" });
        } else {
            let texts: Vec<_> = kept.iter().map(|name| &line[name.place.clone()]).collect();
            out.replace_range(
                first.place.start..last.place.end,
                &texts.join(separator(line, &named)),
            );
        }
    }
    if let Some(default) = default.filter(|name| name.is_removed) {
        if kept.is_empty() {
            return None;
        }
        let rest = &line[default.place.end..];
        let rest = rest.trim_start_matches(is_blank).strip_prefix(',')?;
        let end = line.len() - rest.trim_start_matches(is_blank).len();
        out.replace_range(default.place.start..end, "");
    }
    Some(out)
}

/// As between the first two names.
fn separator<'a>(line: &'a str, named: &[&Specifier]) -> &'a str {
    let [first, second, ..] = named else { return ", " };
    let gap = &line[first.place.end..second.place.start];
    let after = gap.trim_start_matches(is_blank).strip_prefix(',');
    match after.map(|rest| rest.trim_start_matches(is_blank)) {
        Some(rest) => &gap[..gap.len() - rest.len()],
        None if gap.contains(',') => ",",
        None => ", ",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `-` marks a name that goes, and `!` the default one.
    fn cut(marked: &str) -> Option<String> {
        let mut line = String::new();
        let mut names = Vec::new();
        for part in marked.split_inclusive(['<', '>']) {
            let Some(name) = part.strip_suffix('>') else {
                line.push_str(part.strip_suffix('<').unwrap_or(part));
                continue;
            };
            let is_removed = name.contains('-');
            let is_default = name.contains('!');
            let name = name.trim_start_matches(['-', '!']);
            names.push(Specifier {
                place: line.len()..line.len() + name.len(),
                is_default,
                is_removed,
            });
            line.push_str(name);
        }
        without(&line, &names)
    }

    #[test]
    fn keeps_how_the_line_is_written() {
        for (line, cut_line) in [
            ("import { <a>, <-b> } from 'x';", "import { a } from 'x';"),
            ("import {<-a>,<b>,<c>} from 'x'", "import {b,c} from 'x'"),
            ("import { <a> ,  <-b as c> ,  <d>, } from 'x'", "import { a ,  d, } from 'x'"),
            ("import { <-a>, <b> } from 'x'", "import { b } from 'x'"),
            ("import <!é>, { <-b> } from 'x'", "import é from 'x'"),
            ("import <!a>, {<-b>}from 'x'", "import a from 'x'"),
            ("import <!-a> ,  { <b> } from 'x'", "import { b } from 'x'"),
            ("import <!-a>, { <-b>, <c> } from 'x'", "import { c } from 'x'"),
        ] {
            assert_eq!(cut(line).as_deref(), Some(cut_line), "{line}");
        }
    }

    #[test]
    fn leaves_other_lines_alone() {
        for line in ["import <!-a>, { <-b> } from 'x'", "import { <-b> } from 'x'"] {
            assert_eq!(cut(line), None, "{line}");
        }
    }
}
