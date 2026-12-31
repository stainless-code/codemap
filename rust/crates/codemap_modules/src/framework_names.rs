//! Names for folders that a framework gives without a setting. They stand only
//! in a tsconfig that an install or the first start writes.

use crate::own_packages::OwnPackages;
use crate::paths::{folder_of, join};

struct Name {
    /// What a `package.json` around the file has to name.
    framework: &'static str,
    prefix: &'static str,
    /// From the folder of that `package.json`, the first one that has the file.
    folders: &'static [&'static str],
}

const NAMES: [Name; 8] = [
    // Up to version 2: <https://svelte.dev/docs/kit/$lib>
    Name { framework: "@sveltejs/kit", prefix: "$lib", folders: &["src/lib"] },
    // `app` since version 4: <https://nuxt.com/docs/4.x/api/nuxt-config#alias>
    Name { framework: "nuxt", prefix: "~~", folders: &["."] },
    Name { framework: "nuxt", prefix: "@@", folders: &["."] },
    Name { framework: "nuxt", prefix: "~", folders: &["app", "."] },
    Name { framework: "nuxt", prefix: "@", folders: &["app", "."] },
    Name { framework: "nuxt", prefix: "#shared", folders: &["shared"] },
    Name { framework: "nuxt", prefix: "#server", folders: &["server"] },
    // <https://docusaurus.io/docs/docusaurus-core#site>
    Name { framework: "@docusaurus/core", prefix: "@site", folders: &["."] },
];

/// Where such an import can lead, from the top of the project.
pub(crate) fn places_of(packages: &OwnPackages, file: &str, specifier: &str) -> Vec<String> {
    let named = NAMES.iter().find_map(|name| {
        let rest = specifier.strip_prefix(name.prefix)?;
        (rest.is_empty() || rest.starts_with('/')).then_some((name, rest))
    });
    let Some((name, rest)) = named else {
        return Vec::new();
    };
    let Some(top) = packages.folder_using(folder_of(file), name.framework) else {
        return Vec::new();
    };
    let below = |folder: &&str| join(&join(&top, folder), rest.trim_start_matches('/'));
    name.folders.iter().map(below).collect()
}
