//! The code of a line, as long as the file is the one in the index.

use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use codemap_project::paths::LinkFree;
use codemap_text::{cut_line, js};
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};
use sha2::{Digest, Sha256};

use crate::sql::{json, rows};

const CODE_UNITS: u32 = 100;

/// Why there is no code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LeftOut {
    /// Since the last index.
    Changed,
    Gone,
}

pub(crate) struct CodeReader {
    files: FxHashMap<String, Option<OpenFile>>,
}

struct OpenFile {
    bytes: Vec<u8>,
    has_indexed_time: bool,
    indexed_hash: String,
    has_indexed_content: Option<bool>,
}

const INDEXED: &str = "
  SELECT path, content_hash, size, last_modified FROM files
  WHERE path IN (SELECT value FROM json_each(?))";

impl CodeReader {
    pub(crate) fn open<'a>(
        db: &Connection,
        root: &Path,
        paths: impl Iterator<Item = &'a str>,
    ) -> rusqlite::Result<Self> {
        let paths: Vec<_> = paths.collect::<FxHashSet<_>>().into_iter().collect();
        let mut link_free = LinkFree::default();
        let files = rows(db, INDEXED, [json(&paths)], |row| {
            let path: String = row.get(0)?;
            let indexed: (String, i64, i64) = (row.get(1)?, row.get(2)?, row.get(3)?);
            let file = OpenFile::open(root, &path, indexed, &mut link_free);
            Ok((path, file))
        })?;
        Ok(Self { files: files.into_iter().collect() })
    }

    /// The line around a name that starts in `column`.
    pub(crate) fn read(
        &mut self,
        path: &str,
        line: u32,
        column: u32,
        name: &str,
    ) -> Result<String, LeftOut> {
        let Some(Some(file)) = self.files.get_mut(path) else { return Err(LeftOut::Gone) };
        let code = String::from_utf8_lossy(line_at(&file.bytes, line)).into_owned();
        let name = name.rsplit('.').next().unwrap_or(name);
        let has_name = at_unit(&code, column).is_some_and(|rest| rest.starts_with(name));
        if file.has_indexed_time && has_name || file.has_indexed_content() {
            Ok(shorten(&code, column))
        } else {
            Err(LeftOut::Changed)
        }
    }
}

impl OpenFile {
    fn open(
        root: &Path,
        path: &str,
        (indexed_hash, size, last_modified): (String, i64, i64),
        link_free: &mut LinkFree,
    ) -> Option<Self> {
        let found = link_free.metadata(root, path).filter(std::fs::Metadata::is_file)?;
        let mut bytes = fs::read(root.join(path)).ok()?;
        codemap_text::to_utf8(&mut bytes);
        let time = found.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis();
        let has_indexed_time =
            i64::try_from(found.len()) == Ok(size) && i64::try_from(time) == Ok(last_modified);
        Some(Self { bytes, has_indexed_time, indexed_hash, has_indexed_content: None })
    }

    fn has_indexed_content(&mut self) -> bool {
        *self.has_indexed_content.get_or_insert_with(|| {
            hash_of(&String::from_utf8_lossy(&self.bytes)) == self.indexed_hash
        })
    }
}

/// As in `files.content_hash`.
pub(crate) fn hash_of(text: &str) -> String {
    let digits = b"0123456789abcdef";
    let hash = Sha256::digest(text.as_bytes());
    let digits =
        hash.iter().flat_map(|byte| [byte >> 4, byte & 15]).map(|half| digits[usize::from(half)]);
    digits.map(char::from).collect()
}

/// Nothing behind the last line.
fn line_at(bytes: &[u8], line: u32) -> &[u8] {
    let index = usize::try_from(line).unwrap_or(usize::MAX).saturating_sub(1);
    bytes.split(|byte| *byte == b'\n').nth(index).unwrap_or_default()
}

fn at_unit(text: &str, column: u32) -> Option<&str> {
    let mut left = column;
    for (index, c) in text.char_indices() {
        if left == 0 {
            return Some(&text[index..]);
        }
        left = left.checked_sub(if u32::from(c) > 0xffff { 2 } else { 1 })?;
    }
    (left == 0).then_some("")
}

fn shorten(source: &str, column: u32) -> String {
    let line = &source[js::spaces(source)..];
    let indent = js::utf16_len(&source[..js::spaces(source)]);
    let found = cut_line(js::trim_end(line), column.saturating_sub(indent), CODE_UNITS);
    let Some(cut) = found.cut else { return found.text.to_owned() };
    let start = if cut.column_start > 0 { "…" } else { "" };
    let is_cut_at_end = cut.column_start + js::utf16_len(found.text) < cut.line_length;
    format!("{start}{}{}", found.text, if is_cut_at_end { "…" } else { "" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_is_shown_without_its_indent() {
        assert_eq!(line_at(b"a\nb\n", 2), b"b");
        assert_eq!(line_at(b"a\nb\n", 9), b"");
        assert_eq!(shorten("  save();  ", 2), "save();");
        let long = format!("  {}save({});", "x".repeat(90), "y".repeat(90));
        let code = shorten(&long, 92);
        assert!(code.starts_with("…x") && code.contains("save(yy") && code.ends_with("y…"));
        assert_eq!(at_unit("a😀b", 3), Some("b"));
        assert_eq!(at_unit("a😀b", 2), None);
    }
}
