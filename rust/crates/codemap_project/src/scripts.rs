//! Scripts whose name doesn't say the language: `bin/run` that starts with
//! `#!/usr/bin/env python3`.

use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

/// Names without a dot.
pub(crate) const PATTERN: &str = "**/+([!.])";

/// The longest first line that Linux reads.
const LONGEST: u64 = 256;

pub(crate) fn has_no_ending(path: &str) -> bool {
    !path.rsplit('/').next().unwrap_or(path).contains('.')
}

pub(crate) fn runs_python(file: &Path) -> bool {
    // Opening a pipe would wait for somebody to write.
    let is_file = fs::symlink_metadata(file).is_ok_and(|found| found.is_file());
    codemap_text::runs_python(&if is_file { first_line(file) } else { String::new() })
}

fn first_line(file: &Path) -> String {
    let mut start = Vec::new();
    // What can't be read has none.
    let _ = File::open(file).and_then(|file| file.take(LONGEST).read_to_end(&mut start));
    let line = start.split(|byte| *byte == b'\n').next().unwrap_or_default();
    String::from_utf8_lossy(line).into_owned()
}
