//! Names that stand in one place of the whole project: where they are declared.

use std::collections::BTreeSet;

use codemap_project::Config;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::{Problem, read_texts};

/// Those of `names` that no other place in any text has, comments and documents
/// included.
pub fn find_unwritten(
    config: &Config,
    given: Option<&[String]>,
    names: BTreeSet<String>,
) -> Result<BTreeSet<String>, Problem> {
    if names.is_empty() {
        return Ok(names);
    }
    let lengths = names.iter().map(String::len);
    let (shortest, longest) = (lengths.clone().min(), lengths.max());
    let sought: FxHashSet<&[u8]> = names.iter().map(String::as_bytes).collect();
    let is_sought = |word: &&[u8]| {
        let length = Some(word.len());
        length >= shortest && length <= longest && sought.contains(word)
    };
    let find = |text: &str, _: &str| -> Vec<String> {
        let found = words_of(text).filter(is_sought);
        found.map(|word| String::from_utf8_lossy(word).into_owned()).collect()
    };
    let found = read_texts(config, given, |_| true, find)?;
    let mut places: FxHashMap<String, usize> = FxHashMap::default();
    for name in found {
        *places.entry(name).or_default() += 1;
    }
    Ok(names.into_iter().filter(|name| places.get(name).is_none_or(|places| *places < 2)).collect())
}

/// A byte of a letter that isn't ASCII belongs to the word as well.
fn words_of(text: &str) -> impl Iterator<Item = &[u8]> {
    let is_in_word = |byte: &u8| byte.is_ascii_alphanumeric() || *byte == b'_' || !byte.is_ascii();
    text.as_bytes().split(move |byte| !is_in_word(byte)).filter(|word| !word.is_empty())
}
