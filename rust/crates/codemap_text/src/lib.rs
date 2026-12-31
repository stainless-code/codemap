mod cut;
mod encoding;
pub mod globals;
mod java;
pub mod js;
mod lines;
mod load_pattern;
mod locale;
mod markers;
mod near;
mod python;
mod removed;
mod scripts;

use sha2::{Digest, Sha256};

pub use cut::{Cut, CutLine, cut_end, cut_line};
pub use encoding::{text_of, to_utf8};
pub use java::{has_java_ending, nearest_in_java};
pub use lines::{Lines, Position};
pub use load_pattern::{LoadPattern, escaped_glob};
pub use locale::locale_compare;
pub use markers::{Marker, Suppression, Tags, markers, markers_with, suppressions};
pub use near::{did_you_mean, near_pattern};
pub use python::{
    Dunder, OutsideBase, PLAIN_DECORATORS, PYTHON_BUILTINS, is_distinctive, load_pattern_of,
};
pub use removed::{removed_message, renamed_message};
pub use scripts::{
    DENO_CONFIGS, VITE_CONFIGS, has_go_ending, has_python_ending, is_deno_config, is_go_manifest,
    is_python_manifest, is_python_settings, runs_python,
};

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
