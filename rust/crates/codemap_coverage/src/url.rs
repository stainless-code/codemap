//! Paths in reports that are written as URLs.

use std::path::PathBuf;

use percent_encoding::percent_decode_str;

/// `fileURLToPath` of Node
pub(crate) fn to_path(url: &str) -> Option<PathBuf> {
    let rest = url.strip_prefix("file://")?;
    let rest = rest.split(['?', '#']).next()?;
    let (host, path) = rest.split_at(rest.find('/')?);
    let lower = path.to_ascii_lowercase();
    if lower.contains("%2f") || cfg!(windows) && lower.contains("%5c") {
        return None;
    }
    let path = percent_decode_str(path).decode_utf8().ok()?;
    let is_here = host.is_empty() || host == "localhost";
    if cfg!(windows) {
        // `/C:/folder`, and `//server/share`
        return Some(if is_here {
            let bare = path.trim_start_matches('/');
            // A report from another system has no drive.
            let has_drive = bare.as_bytes().get(1) == Some(&b':');
            PathBuf::from(if has_drive { bare } else { &path })
        } else {
            PathBuf::from(format!("//{host}{path}"))
        });
    }
    is_here.then(|| PathBuf::from(&*path))
}
