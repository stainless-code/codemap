//! Answers as the tests compare them.

use std::path::{MAIN_SEPARATOR_STR, Path};

use regex::{Captures, Regex};

/// A name such as `<root>` stands for its folder, and paths below it are written
/// with `/`, also on Windows.
pub(crate) fn without_folders(text: &str, folders: &[(&Path, &str)]) -> String {
    let text = folders.iter().fold(text.to_owned(), |text, (folder, name)| {
        // `C:\top` joined with `packages/app` has both separators.
        let folder = folder.to_str().unwrap().replace('/', MAIN_SEPARATOR_STR);
        // JSON writes each `\` of a path on Windows twice.
        text.replace(&folder.replace('\\', r"\\"), name).replace(&folder, name)
    });
    // Not the `\` of a quote behind the path.
    let below = Regex::new(r#"<(?:root|top)>(?:\\*[^\s"\\])+"#).unwrap();
    let with_slashes = |path: &Captures| path[0].replace(r"\\", "/").replace('\\', "/");
    below.replace_all(&text, with_slashes).into_owned()
}
