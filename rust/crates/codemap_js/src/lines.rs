use codemap_text::count;
use memchr::memchr_iter;
use oxc::span::Span;

/// A place as the index has it: lines from 1, columns from 0 in UTF-16 units.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Position {
    pub line: u32,
    pub column: u32,
}

/// Where lines start, and what JavaScript counts. oxc counts bytes.
pub(crate) struct Lines {
    starts: Vec<u32>,
    wide: Vec<WideChar>,
    end: u32,
}

/// A character that isn't ASCII.
struct WideChar {
    end: u32,
    /// Bytes minus UTF-16 units, from the start of the file to `end`.
    surplus: u32,
}

impl Lines {
    pub(crate) fn of(source: &str) -> Self {
        let mut starts = vec![0];
        starts.extend(memchr_iter(b'\n', source.as_bytes()).map(|at| count(at + 1)));
        let mut wide = Vec::new();
        if !source.is_ascii() {
            let mut surplus = 0;
            for (at, c) in source.char_indices().filter(|(_, c)| !c.is_ascii()) {
                surplus += count(c.len_utf8() - c.len_utf16());
                wide.push(WideChar { end: count(at + c.len_utf8()), surplus });
            }
        }
        Self { starts, wide, end: count(source.len()) }
    }

    pub(crate) fn count(&self) -> u32 {
        count(self.starts.len())
    }

    /// The bytes of each line, with its line break.
    pub(crate) fn ranges(&self) -> impl Iterator<Item = (usize, usize)> + '_ {
        let ends = self.starts.iter().skip(1).copied().chain([self.end]);
        self.starts.iter().zip(ends).map(|(&start, end)| (start as usize, end as usize))
    }

    pub(crate) fn line(&self, offset: u32) -> u32 {
        count(self.starts.partition_point(|&start| start <= offset))
    }

    pub(crate) fn position(&self, offset: u32) -> Position {
        let line = self.line(offset);
        Position { line, column: self.column(line, offset) }
    }

    /// The column in a line that may be before the one of `offset`.
    pub(crate) fn column(&self, line: u32, offset: u32) -> u32 {
        self.utf16(offset) - self.utf16(self.starts[line as usize - 1])
    }

    /// The first line of a span, with the columns of both ends in it.
    pub(crate) fn columns(&self, span: Span) -> (Position, u32) {
        let start = self.position(span.start);
        (start, self.column(start.line, span.end))
    }

    /// The text of a line in front of a column.
    pub(crate) fn before<'a>(&self, source: &'a str, line: u32, column: u32) -> &'a str {
        let rest = &source[self.starts[line as usize - 1] as usize..];
        let mut left = column;
        let end = rest.char_indices().find(|(_, c)| {
            let is_end = left == 0;
            left = left.saturating_sub(count(c.len_utf16()));
            is_end
        });
        end.map_or(rest, |(at, _)| &rest[..at])
    }

    fn utf16(&self, offset: u32) -> u32 {
        let before = self.wide.partition_point(|c| c.end <= offset);
        match before.checked_sub(1) {
            Some(last) => offset - self.wide[last].surplus,
            None => offset,
        }
    }
}
