//! What stands above a declaration.

use std::ops::Range;

use codemap_text::js;

pub(crate) struct Comments<'a> {
    source: &'a str,
    /// In the order of the text.
    all: Vec<Range<u32>>,
}

impl<'a> Comments<'a> {
    pub(crate) fn new(source: &'a str) -> Self {
        Self { source, all: Vec::new() }
    }

    pub(crate) fn add(&mut self, place: Range<usize>) {
        self.all.push(codemap_text::count(place.start)..codemap_text::count(place.end));
    }

    pub(crate) fn places(&self) -> impl Iterator<Item = Range<u32>> + '_ {
        self.all.iter().cloned()
    }

    /// The one right in front of a place, if it starts like one that is meant for it.
    pub(crate) fn above(&self, start: usize, doc: &str) -> Option<String> {
        let before = self.all.partition_point(|comment| (comment.start as usize) < start);
        let comment = self.all[..before].last()?;
        let (first, last) = (comment.start as usize, comment.end as usize);
        let text = &self.source[first..last];
        let is_meant = text.starts_with(doc)
            && self.source.get(last..start).is_some_and(|between| js::trim(between).is_empty());
        is_meant.then(|| text_of(text)).filter(|text| !text.is_empty())
    }
}

/// Without the stars.
fn text_of(comment: &str) -> String {
    let inner = comment.trim_start_matches(['/', '*']).trim_end_matches('/').trim_end_matches('*');
    let line = |line: &str| {
        let line = js::trim(line);
        js::trim(line.strip_prefix('*').unwrap_or(line)).to_owned()
    };
    js::trim(&inner.split('\n').map(line).collect::<Vec<_>>().join("\n")).to_owned()
}

#[cfg(test)]
mod tests {
    use super::text_of;

    #[test]
    fn a_comment_is_its_text() {
        for (comment, expected) in [
            ("/** One line. */", "One line."),
            (
                "/**\n   * Two\n   * lines.\n   *\n   * @param a b\n   */",
                "Two\nlines.\n\n@param a b",
            ),
            ("/***/", ""),
        ] {
            assert_eq!(text_of(comment), expected, "{comment}");
        }
    }
}
