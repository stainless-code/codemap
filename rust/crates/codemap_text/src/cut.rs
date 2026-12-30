use crate::js::utf16_len;

const UNITS_BEFORE: u32 = 40;

/// A part of a long line, around what was found in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CutLine<'a> {
    pub text: &'a str,
    /// Nothing for a line that is short enough.
    pub cut: Option<Cut>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cut {
    pub column_start: u32,
    pub line_length: u32,
}

/// Columns and lengths count UTF-16 units, as in the index. A character that
/// takes two of them stays whole.
pub fn cut_line(line: &str, at: u32, most: u32) -> CutLine<'_> {
    if utf16_len(crate::js::trim(line)) <= most {
        return CutLine { text: line, cut: None };
    }
    let line_length = utf16_len(line);
    let start = at.saturating_sub(UNITS_BEFORE).min(line_length.saturating_sub(most));
    let (mut from, mut to) = (line.len(), line.len());
    let (mut column, mut column_start) = (0, start);
    for (index, c) in line.char_indices() {
        if column >= start && index < from {
            (from, column_start) = (index, column);
        }
        column += if u32::from(c) > 0xffff { 2 } else { 1 };
        if from < line.len() && column > column_start + most {
            to = index;
            break;
        }
    }
    CutLine { text: &line[from..to], cut: Some(Cut { column_start, line_length }) }
}

/// The start of a text, with `…` if something is missing.
pub fn cut_end(text: &str, most: u32) -> String {
    if utf16_len(text) <= most {
        return text.to_owned();
    }
    let mut column = 0;
    let end = text.char_indices().find(|(_, c)| {
        column += if u32::from(*c) > 0xffff { 2 } else { 1 };
        column > most
    });
    format!("{}…", &text[..end.map_or(text.len(), |(index, _)| index)])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_line_is_cut_around_the_place() {
        assert_eq!(cut_line("short", 0, 10), CutLine { text: "short", cut: None });
        let line = "x".repeat(100);
        let cut = |at, most| {
            let CutLine { text, cut } = cut_line(&line, at, most);
            (text.len(), cut.map(|cut| cut.column_start))
        };
        assert_eq!(cut(0, 10), (10, Some(0)));
        assert_eq!(cut(60, 10), (10, Some(20)));
        assert_eq!(cut(99, 50), (50, Some(50)));
    }

    #[test]
    fn a_wide_character_stays_whole() {
        let line = format!("{}😀{}", "x".repeat(9), "y".repeat(50));
        assert_eq!(cut_line(&line, 0, 10).text, "x".repeat(9));
        let CutLine { text, cut } = cut_line(&line, 50, 10);
        assert_eq!((text, cut.unwrap().column_start), ("yyyyyyyyyy", 11));
        assert_eq!(cut_end(&line, 10), format!("{}…", "x".repeat(9)));
        assert_eq!(cut_end("a", 1), "a");
    }
}
