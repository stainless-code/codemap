//! Answers as the tests compare them.

use std::path::Path;

use regex::{Captures, Regex};

/// `<root>` stands for the folder, and paths below it are written with `/`, also
/// on Windows.
pub(crate) fn without_folder(text: &str, root: &Path) -> String {
    let root = root.to_str().unwrap();
    // JSON writes each `\` of a path on Windows twice.
    let text = text.replace(&root.replace('\\', r"\\"), "<root>").replace(root, "<root>");
    // Not the `\` of a quote behind the path.
    let below_root = Regex::new(r#"<root>(?:\\*[^\s"\\])+"#).unwrap();
    let with_slashes = |path: &Captures| path[0].replace(r"\\", "/").replace('\\', "/");
    below_root.replace_all(&text, with_slashes).into_owned()
}
