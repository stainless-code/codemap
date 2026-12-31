//! Files of Go that not every build takes.
//! <https://pkg.go.dev/cmd/go#hdr-Build_constraints>

use codemap_project::Config;
use codemap_search::files;
use codemap_text::has_go_ending;

use crate::BIGGEST;

/// The names of systems and processors that count at the end of a file's name.
const PLATFORMS: &[&str] = &[
    "386",
    "aix",
    "amd64",
    "android",
    "arm",
    "arm64",
    "darwin",
    "dragonfly",
    "freebsd",
    "illumos",
    "ios",
    "js",
    "linux",
    "loong64",
    "mips",
    "mips64",
    "mips64le",
    "mipsle",
    "netbsd",
    "openbsd",
    "plan9",
    "ppc64",
    "ppc64le",
    "riscv64",
    "s390x",
    "solaris",
    "wasip1",
    "wasm",
    "windows",
];

/// What to say about links between files if one of them isn't in every build. Two files
/// for different systems can use the same name and never meet.
pub fn note_about_builds<'a>(
    config: &Config,
    linked: impl IntoIterator<Item = &'a str>,
) -> Option<String> {
    let mut bytes = Vec::new();
    let is_for_some = |path: &&str| {
        has_go_ending(path)
            && (has_platform(path)
                || files::read(&config.root, path, BIGGEST, &mut bytes)
                    .is_ok_and(|()| has_build_tag(&String::from_utf8_lossy(&bytes))))
    };
    linked.into_iter().find(is_for_some).map(|file| {
        format!(
            "{file} is for one system or has a build tag. codemap doesn't know which files a build takes, so some of these files may never be in one build together."
        )
    })
}

/// `open_windows.go`, `open_linux_arm64_test.go`, but not `windows.go`
fn has_platform(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let stem = name.strip_suffix(".go").unwrap_or(name);
    let stem = stem.strip_suffix("_test").unwrap_or(stem);
    stem.rsplit_once('_').is_some_and(|(_, last)| PLATFORMS.contains(&last))
}

/// It only counts above `package`.
fn has_build_tag(text: &str) -> bool {
    text.split('\n')
        .take_while(|line| !line.starts_with("package "))
        .any(|line| line.starts_with("//go:build ") || line.starts_with("// +build "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_or_a_line_above_the_package_says_it() {
        for path in ["a/open_windows.go", "open_linux_arm64_test.go", "a_js.go"] {
            assert!(has_platform(path), "{path}");
        }
        for path in ["windows.go", "open_unix.go", "windows_open.go", "a_test.go"] {
            assert!(!has_platform(path), "{path}");
        }
        assert!(has_build_tag("// A\n\n//go:build !windows\n\npackage a\n"));
        assert!(!has_build_tag("package a\n\n//go:build !windows\n"));
    }
}
