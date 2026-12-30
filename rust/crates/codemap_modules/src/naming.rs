//! How a file names a module: in the style of an import that is there, and
//! checked by the resolver.

use std::iter;
use std::path::Path;
use std::rc::Rc;

use serde_json::Value;

use crate::json::texts;
use crate::manifest::Manifest;
use crate::paths::{folder_of, folders_up_from, join, name_of, relative, text};
use crate::resolver::Resolver;
use crate::specifier::{Importer, is_relative, package_name, without_query};
use crate::{ImportKind, Modules};

/// An import that is there, and the file that it leads to.
#[derive(Clone, Copy, Debug)]
pub struct Example<'a> {
    pub specifier: &'a str,
    pub target: &'a str,
}

/// Why there is no name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unnamed {
    /// A `package.json` or a tsconfig has a line for this very name, so that line
    /// decides where it leads.
    Fixed,
    NoName,
}

/// The endings of code, and what a compiler makes of each.
const ENDINGS: [(&str, &[&str]); 11] = [
    (".d.ts", &[".js"]),
    (".d.mts", &[".mjs"]),
    (".d.cts", &[".cjs"]),
    (".ts", &[".js"]),
    (".tsx", &[".js", ".jsx"]),
    (".mts", &[".mjs"]),
    (".cts", &[".cjs"]),
    (".js", &[]),
    (".jsx", &[]),
    (".mjs", &[]),
    (".cjs", &[]),
];

impl Modules {
    /// How `file` names `target`, written like `example`: relative or by an
    /// alias, with the same kind of ending, a folder for its `index`. The
    /// resolver leads the name to `target`. All paths are below the project.
    pub fn name_like(
        &self,
        example: Example,
        file: &str,
        target: &str,
        kind: ImportKind,
    ) -> Result<String, Unnamed> {
        self.look(|| {
            let path = without_query(example.specifier);
            let query = &example.specifier[path.len()..];
            let example = Example { specifier: path, ..example };
            let naming = Naming { resolver: &self.resolver, file, target };
            let leads_there =
                |name: &String| self.resolver.resolve(file, name, kind).as_deref() == Some(target);
            let name = naming.names(&example)?.into_iter().find(leads_there);
            name.map(|name| name + query).ok_or(Unnamed::NoName)
        })
    }
}

struct Naming<'a> {
    resolver: &'a Resolver,
    file: &'a str,
    target: &'a str,
}

/// How an import names its file.
enum Way {
    Relative,
    /// By this pattern of a tsconfig.
    Alias(String),
    /// Below the `baseUrl` of a tsconfig.
    BelowBase,
    /// `#name`
    Private,
    Package,
}

impl Naming<'_> {
    /// All that come into question, the one closest to the example first.
    fn names(&self, example: &Example) -> Result<Vec<String>, Unnamed> {
        let forms = forms(example, self.target);
        let way = self.way_of(example)?;
        let mut names = match &way {
            Way::Relative => return Ok(self.relative_names(example, &forms)),
            Way::Alias(pattern) => self.names_by_alias(pattern, &forms),
            Way::BelowBase => self.names_below_base(&forms),
            Way::Private => self.private_imports().map_or_else(Vec::new, |package| {
                names_by_patterns(&package, "imports", "", &forms)
            }),
            Way::Package => self.names_by_package(example.specifier, &forms),
        };
        // Another package is never named by a way through the folders.
        if !matches!(way, Way::Package) && self.is_in_same_package() {
            names.extend(self.relative_names(example, &forms));
        }
        Ok(names)
    }

    fn way_of(&self, example: &Example) -> Result<Way, Unnamed> {
        let specifier = example.specifier;
        if is_relative(specifier) || Importer::of(self.file) == Importer::Stylesheet {
            return Ok(Way::Relative);
        }
        let file = self.resolver.root().join(self.file);
        let mappings = self.resolver.tsconfigs().mappings_for(&file);
        let led = self.resolver.root().join(example.target);
        let led = text(&led);
        for mapping in &mappings {
            let mapped = mapping.mapped(specifier);
            let is_meant = mapped.iter().any(|target| led.starts_with(split_ending(target).0));
            if let Some(pattern) = mapping.pattern(specifier).filter(|_| is_meant) {
                let is_open = pattern.contains('*');
                return if is_open {
                    Ok(Way::Alias(pattern.to_owned()))
                } else {
                    Err(Unnamed::Fixed)
                };
            }
        }
        if specifier.starts_with('#') {
            let package = self.private_imports();
            let is_fixed =
                package.is_some_and(|it| has_line_for(it.fields.get("imports"), specifier));
            return if is_fixed { Err(Unnamed::Fixed) } else { Ok(Way::Private) };
        }
        if let Some(package) = self.resolver.packages().package_of_import(self.file, specifier) {
            let subpath = &specifier[package_name(specifier).len()..];
            let is_fixed = subpath.is_empty()
                || has_line_for(package.fields.get("exports"), &format!(".{subpath}"));
            return if is_fixed { Err(Unnamed::Fixed) } else { Ok(Way::Package) };
        }
        Ok(Way::BelowBase)
    }

    fn relative_names(&self, example: &Example, forms: &[String]) -> Vec<String> {
        let at_top = |path: &str| join("/", path);
        let folder = at_top(folder_of(self.file));
        // Only a stylesheet can leave out the `./`.
        let is_plain =
            !is_relative(example.specifier) && Importer::of(self.file) == Importer::Stylesheet;
        let name = |form: &String| {
            let way = relative(Path::new(&folder), Path::new(&at_top(form)));
            if is_plain || is_relative(&way) { way } else { format!("./{way}") }
        };
        forms.iter().map(name).collect()
    }

    /// The pattern of the example goes first, then the shortest name.
    fn names_by_alias(&self, pattern: &str, forms: &[String]) -> Vec<String> {
        let file = self.resolver.root().join(self.file);
        let mut names = Vec::new();
        for (place, form) in forms.iter().enumerate() {
            let path = text(&self.resolver.root().join(form));
            for mapping in self.resolver.tsconfigs().mappings_for(&file) {
                for (own, name) in mapping.names_of(&path) {
                    names.push((own != pattern, place, name.len(), name));
                }
            }
        }
        names.sort();
        names.into_iter().map(|(.., name)| name).collect()
    }

    fn names_below_base(&self, forms: &[String]) -> Vec<String> {
        let file = self.resolver.root().join(self.file);
        let mappings = self.resolver.tsconfigs().mappings_for(&file);
        let root = self.resolver.root();
        let name = |form: &String| {
            mappings
                .iter()
                .filter_map(|it| it.name_below_base(&root.join(form)))
                .collect::<Vec<_>>()
        };
        forms.iter().flat_map(name).collect()
    }

    /// The package of the example, or the one that has the file now.
    fn names_by_package(&self, specifier: &str, forms: &[String]) -> Vec<String> {
        let packages = self.resolver.packages();
        let named = packages.package_of_import(self.file, specifier);
        let holder =
            folders_up_from(folder_of(self.target)).find_map(|it| packages.named_package_in(it));
        let mut names = Vec::new();
        for package in named.into_iter().chain(holder) {
            let Some(name) = package.name() else { continue };
            if package.field("exports").is_some() {
                names.extend(names_by_patterns(&package, "exports", name, forms));
            } else {
                let below = forms.iter().filter_map(|form| below(&package.folder, form));
                names.extend(below.map(|rest| format!("{name}/{rest}")));
            }
        }
        names
    }

    fn private_imports(&self) -> Option<Rc<Manifest>> {
        self.resolver.packages().nearest_manifest(folder_of(self.file))
    }

    fn is_in_same_package(&self) -> bool {
        let folder_of_package = |path: &str| {
            let package = self.resolver.packages().nearest_manifest(folder_of(path));
            package.map(|package| package.folder.clone())
        };
        folder_of_package(self.file) == folder_of_package(self.target)
    }
}

/// The names that the patterns with a `*` in `exports` or `imports` give a file.
fn names_by_patterns(package: &Manifest, field: &str, name: &str, forms: &[String]) -> Vec<String> {
    let entries = package.fields.get(field).and_then(Value::as_object);
    let entries = entries.into_iter().flatten().filter_map(|(key, entry)| {
        let (before, after) = key.split_once('*')?;
        Some((before.strip_prefix('.').unwrap_or(before), after, texts(entry)))
    });
    let mut names = Vec::new();
    for (before, after, targets) in entries {
        for form in forms.iter().filter_map(|form| below(&package.folder, form)) {
            let exact = targets.iter().filter_map(|target| {
                let (start, end) = target.strip_prefix("./").unwrap_or(target).split_once('*')?;
                form.strip_prefix(start)?.strip_suffix(end)
            });
            // `./dist/*.js` is built from `src`, so any end of the path can stand
            // for the star. The resolver knows.
            let tails = form.match_indices('/').map(|(slash, _)| &form[slash + 1..]);
            let stars = exact.chain(iter::once(form)).chain(tails);
            names.extend(stars.map(|star| format!("{name}{before}{star}{after}")));
        }
    }
    names
}

fn has_line_for(entries: Option<&Value>, key: &str) -> bool {
    entries.is_some_and(|entries| entries.get(key).is_some())
}

fn below<'a>(folder: &str, path: &'a str) -> Option<&'a str> {
    if folder == "." { Some(path) } else { path.strip_prefix(folder)?.strip_prefix('/') }
}

/// The path of `target`, written like the example: with or without its ending,
/// and so on. The other ways to write it follow, for a name that leads somewhere
/// else.
fn forms(example: &Example, target: &str) -> Vec<String> {
    let (written, old) = (name_of(example.specifier), name_of(example.target));
    let (stem, ending) = split_ending(target);
    let compiled = ENDINGS.iter().find(|(own, _)| *own == ending).map_or(&[][..], |(_, made)| made);
    let compiled = compiled.iter().map(|made| format!("{stem}{made}"));
    let full = target.to_owned();
    if written == old {
        return iter::once(full).chain(compiled).chain([stem.to_owned()]).collect();
    }
    let (written_stem, written_ending) = split_ending(written);
    let (old_stem, old_ending) = split_ending(old);
    if written_stem == old_stem && !written_ending.is_empty() {
        let same = (old_ending == ending).then(|| format!("{stem}{written_ending}"));
        return same.into_iter().chain(compiled).chain([full]).collect();
    }
    let is_folder = matches!(written, "" | "." | "..");
    let left_out = old.strip_prefix(written).filter(|rest| !is_folder && rest.starts_with('.'));
    let short = left_out.and_then(|end| target.strip_suffix(end)).unwrap_or(stem);
    let folder = (name_of(stem) == "index").then(|| folder_of(target));
    let names_index = left_out.is_some() && written_stem == "index";
    let (first, second) = if names_index { (Some(short), folder) } else { (folder, Some(short)) };
    let short = first.into_iter().chain(second).chain([stem]).map(str::to_owned);
    short.chain(compiled).chain([full]).collect()
}

/// The endings with which code may name a file: its own, and the one that a
/// compiler gives it.
pub fn written_endings(path: &str) -> Vec<&'static str> {
    let (_, own) = split_ending(path);
    let found = ENDINGS.iter().find(|(ending, _)| *ending == own);
    found.map_or_else(Vec::new, |(ending, made)| {
        iter::once(*ending).chain(made.iter().copied()).collect()
    })
}

/// `("src/a", ".d.ts")`. The ending is empty for a file that isn't code.
pub fn split_ending(path: &str) -> (&str, &str) {
    let ending = ENDINGS.iter().map(|(ending, _)| *ending).find(|ending| {
        path.strip_suffix(ending)
            .is_some_and(|stem| !name_of(stem).is_empty() && !stem.ends_with('/'))
    });
    ending.map_or((path, ""), |ending| path.split_at(path.len() - ending.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_form_is_written_like_the_example() {
        for (specifier, old, target, form) in [
            ("./a", "src/a.ts", "lib/b.ts", "lib/b"),
            ("./a.js", "src/a.ts", "lib/b.ts", "lib/b.js"),
            ("./a.ts", "src/a.ts", "lib/b.ts", "lib/b.ts"),
            ("./a.js", "src/a.tsx", "lib/b.tsx", "lib/b.js"),
            ("./a.jsx", "src/a.tsx", "lib/b.tsx", "lib/b.jsx"),
            ("./a.js", "src/a.ts", "lib/b.mts", "lib/b.mjs"),
            ("./a.js", "src/a.js", "lib/b.ts", "lib/b.ts"),
            ("./a.js", "src/a.d.ts", "lib/b.d.ts", "lib/b.js"),
            ("./a.d", "src/a.d.ts", "lib/b.d.ts", "lib/b.d"),
            ("./a", "src/a.ios.ts", "lib/b.ios.ts", "lib/b"),
            ("./a.test", "src/a.test.ts", "lib/b.test.ts", "lib/b.test"),
            ("./lib", "src/lib/index.ts", "src/new/index.ts", "src/new"),
            ("./lib", "src/lib/index.ts", "src/new/main.ts", "src/new/main"),
            ("./lib/index", "src/lib/index.ts", "src/new/index.ts", "src/new/index"),
            ("./lib/index.js", "src/lib/index.ts", "src/new/index.ts", "src/new/index.js"),
            ("..", "src/index.ts", "src/new/index.ts", "src/new"),
            ("./a", "src/a.ts", "src/a/index.ts", "src/a"),
            ("./a.vue", "src/a.vue", "src/b.vue", "src/b.vue"),
            ("./data", "src/data.json", "src/b.json", "src/b"),
        ] {
            let example = Example { specifier, target: old };
            assert_eq!(forms(&example, target)[0], form, "{specifier} {target}");
        }
    }
}
