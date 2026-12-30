use std::sync::LazyLock;

use regex::Regex;

use crate::js;
use crate::rows::{Marker, Suppression};

/// `\s` of JavaScript, for use inside of a class.
const S: &str =
    r"\t\n\x0b\x0c\r \xa0\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
const S_ON_ONE_LINE: &str =
    r"\t\x0b\x0c\r \xa0\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

static MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?-u:\b)(TODO|FIXME|HACK|NOTE)[{S}:]+([^\n\r\x{{2028}}\x{{2029}}]+)"
    ))
    .expect("a valid pattern")
});

static SUPPRESSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?:^|\n)[{S_ON_ONE_LINE}]*(?://|#|--|<!--|/\*+)[{S}]*(codemap-ignore-(next-line|file))[{S}]+([0-9A-Za-z_.\-/:@]+)"
    ))
    .expect("a valid pattern")
});

pub fn markers(source: &str) -> Vec<Marker> {
    let mut line = 1;
    let mut line_start = 0;
    let mut seen = 0;
    MARKER
        .captures_iter(source)
        .map(|found| {
            let tag = found.get(1).expect("the tag is not optional");
            for (at, _) in source[seen..tag.start()].match_indices('\n') {
                line += 1;
                line_start = seen + at + 1;
            }
            seen = tag.start();
            let column_start = js::utf16_len(&source[line_start..tag.start()]);
            Marker {
                line_number: line,
                kind: tag.as_str().to_owned(),
                content: js::trim(&found[2]).to_owned(),
                column_start,
                column_end: column_start + tag.len() as u32,
            }
        })
        .collect()
}

pub fn suppressions(source: &str) -> Vec<Suppression> {
    SUPPRESSION
        .captures_iter(source)
        .map(|found| {
            let keyword = found.get(1).expect("the keyword is not optional");
            let line = source[..keyword.start()].matches('\n').count() as u32 + 1;
            Suppression {
                line_number: if &found[2] == "file" { 0 } else { line + 1 },
                recipe_id: found[3].to_owned(),
            }
        })
        .collect()
}
