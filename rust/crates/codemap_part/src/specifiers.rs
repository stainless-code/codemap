//! What a file imports, found in its text without a parser. Comments and texts
//! that look like an import count too: one file too many does no harm.

use std::borrow::Cow;
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use codemap_modules::ImportKind;
use regex::bytes::Regex;

/// `("./a", Import)`
pub(crate) type Specifier = (String, ImportKind);

/// Spaces and comments. The two in hex are U+00A0 and U+FEFF.
const GAP: &str = r"(?:\s|\xc2\xa0|\xef\xbb\xbf|/\*[^*]*\*+(?:[^/*][^*]*\*+)*/|//[^\r\n]*[\r\n])*";
/// Of Jest and Vitest.
const LOADERS: &str = "importActual|importMock|requireActual|requireMock|mock|doMock";
const TEXT: &str = r#"["']([^"'\r\n]+)["']"#;

static PATTERNS: LazyLock<[Regex; 3]> = LazyLock::new(|| {
    [
        format!(r"(?-u)\b(from|import|require|{LOADERS})\b{GAP}(?:url)?\(?{GAP}{TEXT}"),
        format!(r"(?-u)\b({LOADERS})\b{GAP}<[\x00-\xff]{{0,1000}}?>{GAP}\({GAP}{TEXT}"),
        r#"(?i-u)<(script)\s(?:[^>]*\s)?src\s*=\s*["']?([^"'\s>]+)"#.to_owned(),
    ]
    .map(|pattern| Regex::new(&pattern).expect("a valid pattern"))
});

/// Nothing for a file that can't be read.
pub(crate) fn read(root: &Path, path: &str) -> Vec<Specifier> {
    let text = fs::read(root.join(path)).unwrap_or_default();
    if path.to_ascii_lowercase().ends_with(".css") {
        let text = String::from_utf8_lossy(&text);
        let places = codemap_css::import_places(&text);
        return places.into_iter().map(|place| (place.name, ImportKind::Import)).collect();
    }
    let found = PATTERNS.iter().flat_map(|pattern| pattern.captures_iter(&text));
    found
        .map(|found| {
            let [_, keyword, specifier] =
                [0, 1, 2].map(|group| found.get(group).map_or(&[][..], |found| found.as_bytes()));
            let kind = if keyword == b"require" { ImportKind::Require } else { ImportKind::Import };
            let specifier = unescape(specifier)
                .unwrap_or_else(|| String::from_utf8_lossy(specifier).into_owned());
            (specifier, kind)
        })
        .collect()
}

/// The text without `\u0061`, `\u{61}` and `\x61`. Nothing if it has none.
pub(crate) fn unescape(text: &[u8]) -> Option<String> {
    static ESCAPE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))")
            .expect("a valid pattern")
    });
    memchr::memchr(b'\\', text)?;
    let text = String::from_utf8_lossy(text);
    let plain = ESCAPE.replace_all(&text, |found: &regex::Captures| {
        let code = found.iter().skip(1).flatten().next().map_or("", |code| code.as_str());
        let letter = u32::from_str_radix(code, 16).ok().and_then(char::from_u32);
        letter.map_or_else(|| found[0].to_owned(), String::from)
    });
    match plain {
        Cow::Borrowed(_) => None,
        Cow::Owned(plain) => Some(plain),
    }
}
