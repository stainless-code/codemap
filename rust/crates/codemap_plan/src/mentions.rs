//! Files that have a name in their text.

use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use codemap_text::js;
use memchr::memmem;
use rayon::prelude::*;
use regex::{Captures, Regex};

/// `\u0061` is another way to write `a`, also in a name.
static ESCAPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))")
        .expect("a valid pattern")
});

/// Whether every file that uses it has it in its text. `import a from "./a"`
/// uses a `default` that it doesn't name.
pub(crate) fn can_be_found(name: &str) -> bool {
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^#?[\p{ID_Start}$_][\p{ID_Continue}$]*$").expect("a valid pattern")
    });
    name != "default" && NAME.is_match(name)
}

/// In the order of `files`. One that can't be read may have the name, too.
pub(crate) fn files_with(root: &Path, files: &[String], names: &[String]) -> Vec<String> {
    let has_name = |file: &&String| {
        let Ok(text) = fs::read(root.join(file)) else { return true };
        if names.iter().any(|name| has_word(&text, name)) {
            return true;
        }
        let has_escape =
            ["\\u", "\\x"].iter().any(|start| memmem::find(&text, start.as_bytes()).is_some());
        has_escape && {
            let text = String::from_utf8_lossy(&text);
            let text = ESCAPE.replace_all(&text, |escape: &Captures| {
                let digits =
                    escape.iter().skip(1).flatten().next().map_or("", |digits| digits.as_str());
                let letter = u32::from_str_radix(digits, 16).ok().and_then(char::from_u32);
                letter.map_or_else(|| escape[0].to_owned(), String::from)
            });
            names.iter().any(|name| has_word(text.as_bytes(), name))
        }
    };
    files.par_iter().filter(has_name).cloned().collect()
}

/// Not as a part of a longer name.
fn has_word(text: &[u8], name: &str) -> bool {
    let ends_word = |byte: Option<&u8>| byte.is_none_or(|&byte| !js::is_word(byte) && byte != b'$');
    memmem::find_iter(text, name)
        .any(|at| ends_word(text[..at].last()) && ends_word(text.get(at + name.len())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_whole_names_however_they_are_written() {
        let folder = tempfile::tempdir().unwrap();
        let texts = [
            ("call.ts", "run()", true),
            ("escaped.ts", r"r\u0075n()", true),
            ("braces.ts", r"r\u{75}n()", true),
            ("longer.ts", "rerun(); run$(); $run()", false),
            ("other.ts", r"walk('\u0061')", false),
        ];
        for (file, text, _) in texts {
            fs::write(folder.path().join(file), text).unwrap();
        }
        let mut files: Vec<String> = texts.iter().map(|(file, ..)| (*file).to_owned()).collect();
        files.push("unreadable.ts".to_owned());
        let expected: Vec<&str> = texts.iter().filter(|text| text.2).map(|text| text.0).collect();
        let found = files_with(folder.path(), &files, &["run".to_owned()]);
        assert_eq!(found, [expected, vec!["unreadable.ts"]].concat());
    }

    #[test]
    fn knows_names_that_a_text_does_not_have() {
        assert!(["run", "$run", "#run", "été"].iter().all(|name| can_be_found(name)));
        assert!(!["default", "a-b", "1a", ""].iter().any(|name| can_be_found(name)));
    }
}
