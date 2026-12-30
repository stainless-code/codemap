//! What can stand between the name of a file and its ending: `Menu.ios.tsx`.

use std::rc::Rc;

use rustc_hash::FxHashSet;

use crate::resolver::CODE;

/// Those of React Native, with the Windows, macOS and web versions of it. The
/// plain file has none.
/// <https://reactnative.dev/docs/platform-specific-code>
const PLATFORMS: [&str; 7] = ["", ".native", ".ios", ".android", ".web", ".windows", ".macos"];

/// Any of these in a `package.json` brings the bundler that looks for them.
pub(crate) const REACT_NATIVE: [&str; 4] = ["react-native", "expo", "metro", "react-native-web"];

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Suffixes {
    None,
    /// `moduleSuffixes`, in the order in which TypeScript tries them. Without
    /// `""` it doesn't try the plain name.
    Tsconfig(Rc<[String]>),
    /// A build takes one of them, so all are used.
    Platforms,
}

impl Suffixes {
    /// All that is tried for these endings.
    pub(crate) fn with(&self, endings: &[&str]) -> Vec<String> {
        match self {
            Self::None => endings.iter().map(|end| (*end).to_owned()).collect(),
            Self::Tsconfig(suffixes) => endings
                .iter()
                .flat_map(|end| suffixes.iter().map(move |suffix| format!("{suffix}{end}")))
                .collect(),
            Self::Platforms => PLATFORMS
                .iter()
                .flat_map(|suffix| endings.iter().map(move |end| format!("{suffix}{end}")))
                .collect(),
        }
    }
}

/// The files that other platforms use for an import which leads to `target`, as
/// far as they are among `files`.
pub(crate) fn for_other_platforms<'a>(
    specifier: &str,
    target: &str,
    files: &'a FxHashSet<String>,
) -> Vec<&'a str> {
    let is_one_platform = |stem: &str| suffix_of(stem).is_some();
    let Some(stem) = stem_of(target).filter(|_| {
        // `./Menu.ios` means only that one.
        !is_one_platform(stem_of(specifier).unwrap_or(specifier))
    }) else {
        return Vec::new();
    };
    let stem = suffix_of(stem).map_or(stem, |suffix| &stem[..stem.len() - suffix.len()]);
    // One platform can have a file, and another a folder.
    let other = match stem.strip_suffix("/index") {
        Some(folder) => folder.to_owned(),
        None => format!("{stem}/index"),
    };
    [stem, &other]
        .into_iter()
        .flat_map(|stem| Suffixes::Platforms.with(&CODE).into_iter().map(move |end| (stem, end)))
        .filter_map(|(stem, end)| files.get(&format!("{stem}{end}")))
        .map(String::as_str)
        .filter(|path| *path != target)
        .collect()
}

fn stem_of(path: &str) -> Option<&str> {
    CODE.iter().find_map(|end| path.strip_suffix(end))
}

fn suffix_of(stem: &str) -> Option<&'static str> {
    PLATFORMS[1..].iter().copied().find(|suffix| stem.ends_with(suffix))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_platforms_count_unless_one_is_named() {
        let files = ["a/M.ts", "a/M.ios.tsx", "a/M/index.web.js", "a/M.test.ts", "a/M.ios.css"];
        let files: FxHashSet<String> = files.map(str::to_owned).into_iter().collect();
        let others = |specifier, target| for_other_platforms(specifier, target, &files);
        assert_eq!(others("./M", "a/M.ts"), ["a/M.ios.tsx", "a/M/index.web.js"]);
        assert_eq!(others("./M.js", "a/M.ios.tsx"), ["a/M.ts", "a/M/index.web.js"]);
        assert_eq!(others("./M", "a/M/index.web.js"), ["a/M.ts", "a/M.ios.tsx"]);
        assert_eq!(others("./M.ios", "a/M.ios.tsx"), [""; 0]);
        assert_eq!(others("./M.ios.css", "a/M.ios.css"), [""; 0]);
    }
}
