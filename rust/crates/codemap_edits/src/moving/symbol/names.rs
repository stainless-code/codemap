//! How a file names a module after the move.

use std::cmp::Reverse;
use std::path::Path;

use codemap_js::{Allocator, Source};
use codemap_modules::paths::{folder_of, join, name_of};
use codemap_modules::{Example, ImportKind, Modules, Unnamed, split_ending};
use codemap_project::paths::{resolve, way};

use super::super::mentions::is_code;
use super::code::Code;
use super::links::{Link, Style, Way, line_end_of, links_of};
use crate::ask::Ask;
use crate::sources::read_text;

pub(super) struct Names<'a> {
    pub(super) ask: &'a Ask<'a>,
    pub(super) root: &'a Path,
    /// They know the new file already.
    pub(super) modules: &'a Modules,
}

/// File, name, and the file that it leads to.
type Known = (String, String, String);

/// What becomes of an import that goes along to another file.
pub(super) struct Carried {
    pub(super) module: String,
    /// The file that it leads to.
    pub(super) target: Option<String>,
    /// What a person should look at.
    pub(super) doubt: Option<String>,
}

/// Whether another file could be imported like this one. `./a.js?worker` says how to
/// load that one file.
pub(super) fn is_example(module: &str, target: &str) -> bool {
    is_code(target) && !module.contains('?')
}

/// `./a.js` for `a.js` doesn't say how a file in TypeScript is named.
fn says_an_ending(module: &str, target: &str, new: &str) -> bool {
    let is_script = |path: &str| matches!(split_ending(path).1, ".js" | ".jsx" | ".mjs" | ".cjs");
    split_ending(module).1.is_empty() || is_script(target) == is_script(new)
}

impl Names<'_> {
    pub(super) fn led(&self, file: &str, module: &str, kind: ImportKind) -> Option<String> {
        self.modules.resolve(file, module, kind)
    }

    pub(super) fn led_by(&self, file: &str, link: &Link) -> Option<String> {
        self.led(file, &link.module, kind_of(link))
    }

    /// Like `example`, or like another import, in `file` first and then anywhere.
    pub(super) fn name(
        &self,
        example: Option<Example>,
        file: &str,
        target: &str,
        kind: ImportKind,
    ) -> Result<String, String> {
        let like = |example: Example| self.modules.name_like(example, file, target, kind).ok();
        if let Some(example) = example {
            let found = self.modules.name_like(example, file, target, kind);
            // A way through the folders into another package is no answer to that.
            let is_far = self.modules.package_folder(file) != self.modules.package_folder(target);
            match found {
                Ok(name) => return Ok(name),
                Err(Unnamed::Fixed) if is_far => {
                    return Err(format!(
                        "{file} imports \"{}\", and for {target} a package.json would need such a name too",
                        example.specifier
                    ));
                }
                Err(_) => {}
            }
        }
        let others = self.examples(file, target);
        let others =
            others.iter().map(|(file, specifier, target)| Example { file, specifier, target });
        // A project without a single import has no style yet. Node needs the ending.
        let (stem, ending) = split_ending(name_of(file));
        let mut own = [format!("./{stem}"), format!("./{stem}.js")];
        if ending.ends_with("js") {
            own.reverse();
        }
        let own = own.iter().map(|specifier| Example { file, specifier, target: file });
        others
            .chain(own)
            .find_map(like)
            .ok_or_else(|| format!("no name leads from {file} to {target}"))
    }

    /// Imports of the file itself, and then those closest to it, as most of them
    /// are written: with `.js` or without it.
    fn examples(&self, file: &str, target: &str) -> Vec<Known> {
        let is_near = folder_of(file) == folder_of(target);
        let own_package = self.modules.package_folder(file);
        let is_same_package = own_package == self.modules.package_folder(target);
        let mut all = self.imports_below(file, is_near, !is_near);
        // Nobody names a file of the own package by the name of the package.
        all.retain(|(_, name, led)| {
            name.starts_with('.')
                || !is_same_package
                || self.modules.package_folder(led) == own_package
        });
        all.retain(|(_, name, led)| says_an_ending(name, led, target));
        let around =
            self.imports_around(file, is_near, |name, led| says_an_ending(name, led, target));
        let endings: Vec<&str> = around.iter().map(|(_, name, _)| split_ending(name).1).collect();
        let times = |own: &str| endings.iter().filter(|ending| **ending == own).count();
        let mut ranked: Vec<(usize, usize)> =
            endings.iter().enumerate().map(|(at, ending)| (times(ending), at)).collect();
        ranked.sort_by_key(|(times, at)| (Reverse(*times), *at));
        all.extend(ranked.iter().map(|(_, at)| around[*at].clone()));
        all
    }

    /// Those of the closest folder that has any.
    fn imports_around(
        &self,
        file: &str,
        is_near: bool,
        fits: impl Fn(&str, &str) -> bool,
    ) -> Vec<Known> {
        let mut folders: Vec<&str> =
            file.match_indices('/').rev().map(|(slash, _)| &file[..=slash]).collect();
        folders.push("");
        let around = folders.iter().map(|folder| {
            let mut all = self.imports_below(folder, is_near, false);
            all.retain(|(_, name, led)| fits(name, led));
            all
        });
        around.into_iter().find(|all| !all.is_empty()).unwrap_or_default()
    }

    /// `start` is how the paths of the importing files start.
    fn imports_below(&self, start: &str, is_near: bool, takes_aliases: bool) -> Vec<Known> {
        let mut all: Vec<Known> = self.ask.list(
            "SELECT file_path, source, resolved_path FROM imports
             WHERE file_path >= ?1 AND file_path < ?1 || char(1114111)
               AND resolved_path IS NOT NULL AND kind = 'import' AND (source LIKE '.%' OR ?3)
             ORDER BY (source LIKE './%') = ?2 DESC, id
             LIMIT 50",
            (start, is_near, takes_aliases),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        );
        all.retain(|(_, name, led)| is_example(name, led));
        all
    }

    /// How `file` itself writes the way to another file.
    fn own_way(&self, file: &str, target: &str, kind: ImportKind) -> Option<String> {
        let own = self.imports_below(file, false, false);
        let (_, specifier, led) = own.iter().find(|(from, ..)| from == file)?;
        self.modules.name_like(Example { file, specifier, target: led }, file, target, kind).ok()
    }

    /// How new imports of a file look: like its own, or else like those of `other`
    /// or of a file nearby.
    pub(super) fn style(
        &self,
        code: &Code,
        links: &[Link],
        other: Option<(&Code, &[Link])>,
    ) -> Style {
        let own = |code: &Code, links: &[Link]| {
            let has_quotes = code.text().contains(['"', '\'']);
            Style::of(code, links).or_else(|| has_quotes.then(|| Style::of_text(code.text())))
        };
        let of_other = || other.and_then(|(code, links)| own(code, links));
        let style = own(code, links)
            .or_else(of_other)
            .or_else(|| self.style_near(code.path))
            .unwrap_or_else(|| Style::of_text(code.text()));
        let texts = [Some(code.text()), other.map(|(code, _)| code.text())];
        let with_lines = texts.into_iter().flatten().find(|text| text.contains('\n'));
        style.with_line_end(line_end_of(with_lines.unwrap_or_default()))
    }

    fn style_near(&self, file: &str) -> Option<Style> {
        let around = self.imports_around(file, true, |_, _| true);
        let (path, ..) = around.first()?;
        let text = read_text(self.root, path)?;
        let arena = Allocator::default();
        let source = Source::read(&arena, path, &text)?;
        let code = Code::of(path, &source);
        Style::of(&code, &links_of(&arena, &code))
    }

    /// What a person should know about an import that leads into another package.
    pub(super) fn doubt(&self, file: &str, module: &str, target: &str) -> Option<String> {
        if self.modules.package_folder(file) == self.modules.package_folder(target) {
            return None;
        }
        if module.starts_with('.') {
            return Some("it leads out of its package now".to_owned());
        }
        let is_known = self.modules.declared_package(file, module).is_some();
        (!is_known).then(|| "no package.json around the file names this package".to_owned())
    }

    /// `link` stands in `old`, and its names go to `new`.
    pub(super) fn carry(&self, link: &Link, old: &str, new: &str) -> Result<Carried, String> {
        self.carry_name(&link.module, kind_of(link), old, new)
    }

    pub(super) fn carry_name(
        &self,
        module: &str,
        kind: ImportKind,
        old: &str,
        new: &str,
    ) -> Result<Carried, String> {
        let target = self.led(old, module, kind);
        if let Some(target) = target {
            let is_near = folder_of(old) == folder_of(new) || !module.starts_with('.');
            let stays = is_near && self.led(new, module, kind).as_ref() == Some(&target);
            if stays || target == new {
                return Ok(Carried {
                    module: module.to_owned(),
                    target: Some(target),
                    doubt: None,
                });
            }
            let example = Example { file: old, specifier: module, target: &target };
            let own = self.own_way(new, &target, kind).filter(|_| module.starts_with('.'));
            let name = own.map_or_else(|| self.name(Some(example), new, &target, kind), Ok)?;
            let is_new_way = self.doubt(old, module, &target).is_none();
            let doubt = self.doubt(new, &name, &target).filter(|_| is_new_way);
            return Ok(Carried { module: name, target: Some(target), doubt });
        }
        let is_way = module.starts_with("./") || module.starts_with("../");
        if is_way && folder_of(old) != folder_of(new) {
            // `./icon.svg?raw`
            let path = module.split('?').next().unwrap_or(module);
            let target = join(folder_of(old), path);
            let way = way(&resolve(self.root, folder_of(new)), &self.root.join(&target));
            let start = if way.starts_with("..") { "" } else { "./" };
            let doubt =
                (!self.root.join(&target).exists()).then(|| "it leads to no file".to_owned());
            let module = format!("{start}{way}{}", &module[path.len()..]);
            return Ok(Carried { module, target: None, doubt });
        }
        let package = self.modules.declared_package(old, module);
        let doubt = package
            .filter(|_| self.modules.declared_package(new, module).is_none())
            .map(|package| format!("no package.json around the new place names {package}"));
        Ok(Carried { module: module.to_owned(), target: None, doubt })
    }
}

pub(super) fn kind_of(link: &Link) -> ImportKind {
    let is_type = link.is_type
        || link.way == Way::Import
            && !link.names.is_empty()
            && link.names.iter().all(|name| name.is_type);
    if is_type { ImportKind::Type } else { ImportKind::Import }
}
