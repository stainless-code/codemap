//! Which files `show <name>` needs, so that the first one in a project doesn't
//! have to wait for the whole index.

use std::sync::LazyLock;

use codemap_index::Part;
use codemap_project::{Config, Refusal, find_files};
use memchr::memmem;
use rayon::prelude::*;
use regex::{Captures, Regex};

use super::{Lookup, split_member_name};
use crate::files;

impl Lookup {
    /// The files that mention the name. Nothing if it takes all files: for a
    /// query, or for a name that is almost everywhere or not spelled out.
    pub fn choose_files(&self, config: &Config) -> Result<Option<Part>, Refusal> {
        let Self::Name { name, .. } = self else { return Ok(None) };
        let (holder, name) = split_member_name(name)
            .map_or((None, &**name), |(holder, member)| (Some(holder), member));
        // Why there is no `Store.save` is in the files with `Store`.
        let names: Vec<&str> = holder.into_iter().chain([name]).collect();
        if !names.iter().all(|name| is_spelled_out(name)) {
            return Ok(None);
        }
        let project = find_files(config)?.paths;
        let mention = |path: &&String| {
            let mut bytes = Vec::new();
            // One that can't be read may matter.
            files::read(&config.root, path, u64::MAX, &mut bytes).is_err()
                || mentions(&bytes, &names)
        };
        let files: Vec<String> = project.par_iter().filter(mention).cloned().collect();
        if is_too_common(files.len(), project.len()) {
            return Ok(None);
        }
        let anchors = vec![name.to_owned()];
        Ok(Some(Part { files, anchors, project: project.into_iter().collect() }))
    }
}

/// `export default () => {}` has a name that isn't in the file.
pub(super) fn is_spelled_out(name: &str) -> bool {
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^#?[\p{ID_Start}$_][\p{ID_Continue}$]*$").expect("a valid pattern")
    });
    NAME.is_match(name) && name != "default"
}

/// Then a whole index is hardly slower, and serves the next question too.
const fn is_too_common(mentions: usize, all: usize) -> bool {
    mentions > 200 && mentions > all / 4
}

fn mentions(source: &[u8], names: &[&str]) -> bool {
    let has_name = |source: &[u8]| names.iter().any(|name| has_word(source, name.as_bytes()));
    has_name(source) || {
        let is_escaped =
            [r"\u", r"\x"].iter().any(|start| memmem::find(source, start.as_bytes()).is_some());
        is_escaped && has_name(unescaped(&String::from_utf8_lossy(source)).as_bytes())
    }
}

fn has_word(source: &[u8], word: &[u8]) -> bool {
    let is_part = |byte: Option<&u8>| {
        byte.is_some_and(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$'))
    };
    memmem::find_iter(source, word).any(|start| {
        let before = start.checked_sub(1).and_then(|before| source.get(before));
        !is_part(before) && !is_part(source.get(start + word.len()))
    })
}

/// `\u0061` is another way to write `a`, also in a name.
fn unescaped(source: &str) -> String {
    static ESCAPE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))")
            .expect("a valid pattern")
    });
    let character = |found: &Captures| {
        let code = found.iter().skip(1).flatten().next()?.as_str();
        u32::from_str_radix(code, 16).ok().and_then(char::from_u32).map(String::from)
    };
    ESCAPE
        .replace_all(source, |found: &Captures| {
            character(found).unwrap_or_else(|| found[0].to_owned())
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_name_as_a_whole_word() {
        for (source, is_there) in [
            ("save()", true),
            ("resave save_all $save save2 save$", false),
            ("saves; save", true),
            (r"s\u0061ve", true),
            (r"s\u{61}ves", false),
            (r"\x73ave", true),
            (r"\u{110000} save1", false),
            ("ésave", true),
        ] {
            assert_eq!(mentions(source.as_bytes(), &["save"]), is_there, "{source}");
        }
    }

    #[test]
    fn knows_which_names_are_spelled_out() {
        for (name, expected) in [
            ("save", true),
            ("#own", true),
            ("é$", true),
            ("default", false),
            ("a b", false),
            ("1", false),
        ] {
            assert_eq!(is_spelled_out(name), expected, "{name}");
        }
    }

    #[test]
    fn a_common_name_needs_the_whole_index() {
        assert!(!is_too_common(200, 300));
        assert!(!is_too_common(250, 1000));
        assert!(is_too_common(251, 1000));
    }
}
