//! Which names Nuxt gives to the files of an app, by its folders alone. Its
//! config can add more folders, and nobody runs it here.
//! <https://nuxt.com/docs/4.x/directory-structure>

use std::collections::BTreeMap;

use crate::paths::{extension, folder_of, name_of};

/// Where a name can be used.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Side {
    App,
    Server,
}

/// What a file of the project gives to all others.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Gives<'a> {
    /// All its exports.
    Exports(&'a [Side]),
    Component,
}

/// The folders of an app with its layers, the app itself first. Each ends with a
/// `/`, or is empty.
#[derive(Debug)]
pub(super) struct App {
    pub folder: String,
    pub roots: Vec<String>,
}

const CODE: [&str; 6] = [".ts", ".js", ".mjs", ".mts", ".tsx", ".jsx"];

/// `configs` are the paths of all `nuxt.config.*`.
pub(super) fn apps(configs: &[String]) -> Vec<App> {
    let folder = |config: &String| match folder_of(config) {
        "" | "." => String::new(),
        folder => format!("{folder}/"),
    };
    let mut folders: Vec<String> = configs.iter().map(folder).collect();
    folders.sort_unstable();
    folders.dedup();
    // `layers/shop/` of an app belongs to it, without a word in its config.
    // <https://nuxt.com/docs/4.x/getting-started/layers>
    let app_of = |layer: &str| {
        let (above, _) = layer.trim_end_matches('/').rsplit_once('/')?;
        let app = above.strip_suffix("layers")?;
        (app.is_empty() || app.ends_with('/')).then(|| app.to_owned())
    };
    let mut apps: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for folder in &folders {
        match app_of(folder).filter(|app| folders.contains(app)) {
            Some(app) => apps.entry(app).or_default().push(folder.clone()),
            None => apps.entry(folder.clone()).or_default().insert(0, folder.clone()),
        }
    }
    apps.into_iter().map(|(folder, roots)| App { folder, roots }).collect()
}

/// `path` starts at the root of the app or layer. `has_app_folder` says whether
/// its sources are in `app/`, as they are since version 4.
pub(super) fn gives(path: &str, has_app_folder: bool) -> Option<Gives<'_>> {
    let is_ignored = [".spec.", ".test.", ".stories.", ".d."];
    if is_ignored.iter().any(|part| name_of(path).contains(part)) {
        return None;
    }
    let is_code = CODE.contains(&extension(path));
    if is_code && path.starts_with("server/utils/") {
        return Some(Gives::Exports(&[Side::Server]));
    }
    let is_scanned = |rest: &str| {
        // Files in the folder itself, and the `index` of each folder in it.
        let is_top = match rest.split_once('/') {
            None => true,
            Some((_, file)) => !file.contains('/') && stem(file) == "index",
        };
        is_code && is_top
    };
    let in_shared =
        path.strip_prefix("shared/utils/").or_else(|| path.strip_prefix("shared/types/"));
    if in_shared.is_some_and(is_scanned) {
        return Some(Gives::Exports(&[Side::App, Side::Server]));
    }
    let source = if has_app_folder { path.strip_prefix("app/")? } else { path };
    let scanned = source.strip_prefix("composables/").or_else(|| source.strip_prefix("utils/"));
    if scanned.is_some_and(is_scanned) {
        return Some(Gives::Exports(&[Side::App]));
    }
    let is_component = matches!(extension(path), ".vue" | ".tsx" | ".jsx");
    (is_component && source.starts_with("components/")).then_some(Gives::Component)
}

pub(super) fn has_app_folder<'a>(mut paths: impl Iterator<Item = &'a str>) -> bool {
    const FOLDERS: [&str; 8] = [
        "components/",
        "composables/",
        "layouts/",
        "middleware/",
        "pages/",
        "plugins/",
        "utils/",
        "app.vue",
    ];
    paths.any(|path| {
        let inside = path.strip_prefix("app/");
        inside.is_some_and(|inside| FOLDERS.iter().any(|folder| inside.starts_with(folder)))
    })
}

fn stem(file: &str) -> &str {
    file.split_once('.').map_or(file, |(stem, _)| stem)
}

/// What a default export of a scanned file is called: `useCart` for
/// `composables/use-cart.ts`.
pub(super) fn name_of_default(path: &str) -> String {
    let file = stem(name_of(path));
    let name = if file == "index" { name_of(folder_of(path)) } else { file };
    let words = words(name);
    words.iter().enumerate().map(|(at, word)| cased(word, at > 0)).collect()
}

/// `CommonTagList` for `components/common/TagList.vue`, from the path below
/// `components/`. Words that the file repeats count once.
/// <https://nuxt.com/docs/4.x/directory-structure/app/components#component-names>
pub(super) fn name_of_component(path: &str) -> String {
    const MODES: [&str; 4] = [".client", ".server", ".island", ".global"];
    let mut file = name_of(path);
    file = file.rsplit_once('.').map_or(file, |(name, _)| name);
    while let Some(name) = MODES.iter().find_map(|mode| file.strip_suffix(mode)) {
        file = name;
    }
    if file.eq_ignore_ascii_case("index") {
        file = "";
    }
    let own = words(file);
    let lower = |words: &[&str]| words.iter().map(|word| word.to_lowercase()).collect::<Vec<_>>();
    let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
    let mut above = words(folder);
    let (own_lower, above_lower) = (lower(&own), lower(&above));
    let repeated = (0..above.len()).find(|&at| {
        own_lower.starts_with(&above_lower[at..])
            || above.get(at + 1) == Some(&above[at]) && own_lower.first() == Some(&above_lower[at])
    });
    above.truncate(repeated.unwrap_or(above.len()));
    above.iter().chain(&own).map(|word| cased(word, true)).collect()
}

fn cased(word: &str, is_capital: bool) -> String {
    let mut letters = word.chars();
    let Some(first) = letters.next() else { return String::new() };
    let first: String =
        if is_capital { first.to_uppercase().collect() } else { first.to_lowercase().collect() };
    first + letters.as_str()
}

/// `["my", "HTML", "Card"]` for `my/HTMLCard`, as `scule` splits it.
fn words(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    for part in text.split(['-', '_', '/', '.']) {
        let mut start = 0;
        let mut before: Option<(usize, Option<bool>)> = None;
        for (at, letter) in part.char_indices() {
            let is_upper = (!letter.is_ascii_digit()).then(|| letter.is_uppercase());
            if let Some((last, was_upper)) = before {
                if was_upper == Some(false) && is_upper == Some(true) {
                    found.push(&part[start..at]);
                    start = at;
                } else if was_upper == Some(true) && is_upper == Some(false) && last > start {
                    found.push(&part[start..last]);
                    start = last;
                }
            }
            before = Some((at, is_upper));
        }
        found.push(&part[start..]);
    }
    found.retain(|word| !word.is_empty());
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_component_is_named_after_its_folders() {
        for (path, name) in [
            ("Price.vue", "Price"),
            ("common/TagList.vue", "CommonTagList"),
            ("base/foo/Button.vue", "BaseFooButton"),
            ("base/BaseButton.vue", "BaseButton"),
            ("status/edit/StatusEditIndicator.vue", "StatusEditIndicator"),
            ("form/form-field/index.vue", "FormFormField"),
            ("nav/index.vue", "Nav"),
            ("Chart.client.vue", "Chart"),
            ("my-card.vue", "MyCard"),
            ("ui/HTMLView.vue", "UiHTMLView"),
            ("Item/Item/Item.vue", "Item"),
        ] {
            assert_eq!(name_of_component(path), name, "{path}");
        }
    }

    #[test]
    fn only_the_top_of_a_folder_is_scanned() {
        let exports = |path: &str, is_new| matches!(gives(path, is_new), Some(Gives::Exports(_)));
        assert!(exports("composables/useCart.ts", false) && exports("utils/money.js", false));
        assert!(exports("app/composables/cart/index.ts", true));
        assert!(exports("shared/utils/a.ts", true) && exports("server/utils/db/a.ts", false));
        for path in [
            "composables/cart.test.ts",
            "composables/cart/deep.ts",
            "app/utils/a/b/index.ts",
            "utils/readme.md",
        ] {
            assert!(!exports(path, path.starts_with("app/")), "{path}");
        }
        // With an `app/`, a folder beside it is something else.
        assert!(!exports("utils/money.ts", true));
        assert_eq!(gives("app/components/a/B.vue", true), Some(Gives::Component));
        assert_eq!(gives("components/helper.ts", false), None);
    }

    #[test]
    fn a_default_export_has_the_name_of_its_file() {
        assert_eq!(name_of_default("composables/use-cart.ts"), "useCart");
        assert_eq!(name_of_default("composables/useCart/index.ts"), "useCart");
    }

    #[test]
    fn layers_belong_to_their_app() {
        let configs = ["layers/shop/nuxt.config.ts", "nuxt.config.ts", "docs/nuxt.config.ts"];
        let found = apps(&configs.map(str::to_owned));
        let found: Vec<_> = found.iter().map(|app| (&*app.folder, app.roots.join(" "))).collect();
        assert_eq!(found, [("", " layers/shop/".to_owned()), ("docs/", "docs/".to_owned())]);
    }
}
