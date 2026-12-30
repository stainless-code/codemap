mod cut;
pub mod js;
mod locale;
mod markers;
mod near;
mod removed;

use sha2::{Digest, Sha256};

pub use cut::{Cut, CutLine, cut_end, cut_line};
pub use locale::locale_compare;
pub use markers::{Marker, Suppression, markers, suppressions};
pub use near::did_you_mean;
pub use removed::{removed_message, renamed_message};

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
