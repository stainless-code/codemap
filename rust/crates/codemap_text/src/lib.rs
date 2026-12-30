pub mod js;
mod locale;
mod markers;

pub use locale::locale_compare;
pub use markers::{Marker, Suppression, markers, suppressions};

/// Lines and columns fit into 32 bits: no file with source code has 4 GB.
pub fn count(length: usize) -> u32 {
    u32::try_from(length).expect("a file of less than 4 GB")
}
