//! `use`, `mod` and `extern crate`: what a file takes from others.

use codemap_facts::{Export, INTERNAL, Import, ImportKind, ImportedName};
use ra_ap_syntax::ast::{self, AstNode, HasName};
use ra_ap_syntax::{SyntaxNode, TextRange};

use crate::attributes::attributes_of;
use crate::items::{Reach, reach_of};
use crate::paths::Name;
use crate::walk::Walk;

impl<'a> Walk<'a> {
    pub(crate) fn use_item(&mut self, item: &ast::Use) {
        self.attributes(item.syntax(), None);
        let lines = self.lines_of(item.syntax());
        if let Some(tree) = item.use_tree() {
            self.use_tree(&tree, &[], reach_of(item), lines);
        }
    }

    fn use_tree(
        &mut self,
        tree: &ast::UseTree,
        before: &[Name<'a>],
        reach: Reach,
        lines: (u32, u32),
    ) {
        let mut names = before.to_vec();
        if let Some(path) = tree.path() {
            names.extend(self.segments(&path).unwrap_or_default());
        }
        if let Some(list) = tree.use_tree_list() {
            for inner in list.use_trees() {
                self.use_tree(&inner, &names, reach, lines);
            }
            return;
        }
        if let Some(star) = tree.star_token() {
            names.push(("*", star.text_range()));
        }
        // `use crate::lines::{self}`
        let itself = names.last().filter(|last| last.0 == "self" && names.len() > 1).copied();
        if itself.is_some() {
            names.pop();
        }
        let Some(&(name, range)) = names.last() else { return };
        let alias = tree.rename();
        let local = match &alias {
            Some(alias) => match alias.name() {
                Some(name) => self.name_at(name.syntax().text_range()),
                // `as _`
                None => ("_", alias.syntax().text_range()),
            },
            None => (name, itself.map_or(range, |itself| itself.1)),
        };
        self.add_use(&names, local, reach, lines);
    }

    fn add_use(&mut self, names: &[Name<'a>], local: Name<'a>, reach: Reach, lines: (u32, u32)) {
        let (name, range) = *names.last().expect("somebody has written it");
        let source = self.source_of(&names.iter().map(|(name, _)| *name).collect::<Vec<_>>());
        let is_star = name == "*";
        let (name_at, name_end) = self.columns(range);
        let (at, end) = self.columns(local.1);
        let kind = if is_star { "namespace" } else { "named" };
        let shown = if is_star {
            "*".to_owned()
        } else if local.0 == name {
            name.to_owned()
        } else {
            format!("{name} as {}", local.0)
        };
        let is_at_top = self.innermost().scope == 0;
        if is_at_top && reach != Reach::Private {
            self.facts.exports.push(Export {
                name: local.0,
                kind: if reach == Reach::Internal { INTERNAL } else { "value" },
                at,
                end,
                source: Some(source.clone().into()),
                imported: (!is_star).then_some(name),
                is_type_only: false,
            });
        }
        self.facts.names.push(ImportedName {
            import: self.facts.imports.len(),
            name,
            name_at,
            name_end,
            local: local.0,
            at,
            end,
            start: at.column,
            kind,
        });
        self.facts.imports.push(Import {
            source: source.into(),
            names: serde_json::json!([shown]).to_string(),
            kind: ImportKind::Import,
            is_type_only: false,
            line_start: lines.0,
            line_end: lines.1,
            target: None,
        });
    }

    /// `extern crate serde as other;`
    pub(crate) fn extern_crate(&mut self, item: &ast::ExternCrate) {
        let Some(name) = item.name_ref() else { return };
        let name = self.name_at(name.syntax().text_range());
        let alias = item.rename().and_then(|one| one.name());
        let local = alias.map_or(name, |alias| self.name_at(alias.syntax().text_range()));
        let lines = self.lines_of(item.syntax());
        self.add_use(&[name], local, reach_of(item), lines);
    }

    /// `mod lines;`, which makes another file a part of the crate.
    pub(crate) fn module_file(&mut self, item: &ast::Module, name: &'a str, at: TextRange) {
        self.attributes(item.syntax(), None);
        let name = [&self.modules, &[name][..]].concat().join("::");
        let has_macros = self.has_attribute(item.syntax(), "macro_use");
        let first = if has_macros { "#[macro_use] " } else { "" };
        // `#[cfg_attr(unix, path = "unix.rs")]`: another file on other systems.
        let attributes = attributes_of(item.syntax());
        let paths: Vec<_> = attributes
            .iter()
            .filter_map(|(one, is_conditional)| Some((self.path_in(one)?, *is_conditional)))
            .collect();
        let sources =
            paths.iter().map(|(path, _)| format!("{first}#[path = \"{path}\"] mod {name}"));
        let is_usual = paths.iter().all(|(_, is_conditional)| *is_conditional);
        let usual = is_usual.then(|| format!("{first}mod {name}"));
        let line = self.columns(at).0.line;
        let imports: Vec<_> = sources
            .chain(usual)
            .map(|source| Import {
                source: source.into(),
                names: "[]".to_owned(),
                kind: ImportKind::Mod,
                is_type_only: false,
                line_start: line,
                line_end: line,
                target: None,
            })
            .collect();
        self.facts.imports.extend(imports);
    }
}

impl<'a> Walk<'a> {
    /// Where the types that a file names come from, as far as its top says it.
    pub(crate) fn find_origins(&mut self, root: &SyntaxNode) {
        for item in root.children().filter_map(ast::Item::cast) {
            let own = match &item {
                ast::Item::Use(one) => {
                    if let Some(tree) = one.use_tree() {
                        self.origins_in(&tree, None);
                    }
                    None
                }
                ast::Item::Struct(one) => one.name(),
                ast::Item::Enum(one) => one.name(),
                ast::Item::TypeAlias(one) => one.name(),
                _ => None,
            };
            if let Some(name) = own {
                self.origins.insert(self.name_of(&name), "crate");
            }
        }
    }

    fn origins_in(&mut self, tree: &ast::UseTree, first: Option<&'a str>) {
        let names = tree.path().and_then(|path| self.segments(&path)).unwrap_or_default();
        let first = first.or_else(|| names.first().map(|(name, _)| *name));
        for inner in tree.use_tree_list().iter().flat_map(ast::UseTreeList::use_trees) {
            self.origins_in(&inner, first);
        }
        let alias = tree.rename().and_then(|one| one.name()).map(|name| self.name_of(&name));
        let local = alias.or_else(|| names.last().map(|(name, _)| *name));
        if let (Some(local), Some(first)) = (local, first) {
            self.origins.insert(local, first);
        }
    }
}
