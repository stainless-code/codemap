mod cut;
pub mod js;
mod lines;
mod locale;
mod markers;
mod near;
mod removed;
mod scripts;

use sha2::{Digest, Sha256};

pub use cut::{Cut, CutLine, cut_end, cut_line};
pub use lines::{Lines, Position};
pub use locale::locale_compare;
pub use markers::{Marker, Suppression, markers, suppressions};
pub use near::did_you_mean;
pub use removed::{removed_message, renamed_message};
pub use scripts::runs_python;

/// The tokens of a file as the index stores them, for finding copied code.
#[derive(Debug)]
pub struct CloneTokens {
    pub count: u32,
    /// A JSON array. What the code says in strings and the like is only in it as
    /// a hash. `/`, `hole` and all that starts with `f:` don't count as code.
    pub tokens: String,
    /// A JSON array with the line of each token.
    pub lines: String,
}

/// Whether the lines of a symbol can still be its own, in a file that has changed
/// since: its name stands in the same line, which counts from 1.
pub fn has_name_in_line(text: &str, line: u32, name: &str) -> bool {
    let line = text.split('\n').nth((line as usize).saturating_sub(1)).unwrap_or_default();
    let is_part = |c: char| c.is_alphanumeric() || matches!(c, '_' | '$');
    line.match_indices(name).any(|(at, _)| {
        !line[..at].ends_with(is_part) && !line[at + name.len()..].starts_with(is_part)
    })
}

/// The SHA-256 of a text in hex, as in `files.content_hash`.
pub fn hash(text: &str) -> String {
    hash_of_bytes(text.as_bytes())
}

pub fn hash_of_bytes(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        hex.push(DIGITS[usize::from(byte >> 4)].into());
        hex.push(DIGITS[usize::from(byte & 15)].into());
    }
    hex
}

/// Lines and columns fit into 32 bits: no file with source code has 4 GB.
pub fn count(length: usize) -> u32 {
    u32::try_from(length).expect("a file of less than 4 GB")
}
