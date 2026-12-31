//! `#[test]`, `#[derive(Clone)]` and other words in front of an item.

use codemap_facts::{Decorator, Suite};
use ra_ap_syntax::ast::{self, AstNode};
use ra_ap_syntax::{NodeOrToken, SyntaxKind, SyntaxNode, TextRange, TextSize};

use crate::calls::unquoted;
use crate::docs::is_comment;
use crate::macros::Brackets;
use crate::walk::Walk;

const FRAMEWORK: &str = "cargo-test";

/// Texts behind these words are paths, as in `#[serde(with = "times::seconds")]`. Behind
/// others, `rename = "id"`, a text is only that.
const WITH_PATH: [&str; 12] = [
    "crate",
    "default",
    "deserialize_with",
    "from",
    "getter",
    "into",
    "remote",
    "schema_with",
    "serialize_with",
    "skip_serializing_if",
    "try_from",
    "with",
];

/// They say something to the compiler and name nothing of the project.
const OF_RUST: [&str; 21] = [
    "allow",
    "cold",
    "deny",
    "deprecated",
    "doc",
    "expect",
    "export_name",
    "forbid",
    "global_allocator",
    "ignore",
    "inline",
    "link",
    "macro_export",
    "macro_use",
    "must_use",
    "no_mangle",
    "non_exhaustive",
    "path",
    "recursion_limit",
    "repr",
    "warn",
];

/// What the attributes of an item say.
#[derive(Default)]
pub(crate) struct Attributes<'a> {
    pub(crate) names: Vec<&'a str>,
    /// Those in `#[cfg_attr(…)]`
    sometimes: Vec<&'a str>,
}

impl Attributes<'_> {
    /// `#[test]`, `#[tokio::test]` or `#[rstest]`: the test tool calls it.
    fn is_test(&self) -> bool {
        self.names.iter().chain(&self.sometimes).any(|name| {
            let last = name.rsplit("::").next().unwrap_or(name);
            matches!(last, "test" | "rstest" | "test_case" | "quickcheck" | "bench")
        })
    }
}

/// Also those of `#[unsafe(no_mangle)]` and, with `true`, of
/// `#[cfg_attr(unix, path = "unix.rs", inline)]`.
pub(crate) fn attributes_of(item: &SyntaxNode) -> Vec<(ast::Meta, bool)> {
    fn add(meta: ast::Meta, is_conditional: bool, all: &mut Vec<(ast::Meta, bool)>) {
        let inner: Vec<_> = match &meta {
            ast::Meta::UnsafeMeta(one) => one.meta().into_iter().collect(),
            ast::Meta::CfgAttrMeta(one) => one.metas().collect(),
            _ => Vec::new(),
        };
        let has_condition = is_conditional || matches!(meta, ast::Meta::CfgAttrMeta(_));
        if !matches!(meta, ast::Meta::UnsafeMeta(_)) {
            all.push((meta, is_conditional));
        }
        for one in inner {
            add(one, has_condition, all);
        }
    }
    let mut all = Vec::new();
    let metas = item.children().filter_map(ast::Attr::cast).filter_map(|one| one.meta());
    metas.for_each(|meta| add(meta, false, &mut all));
    all
}

fn path_of(meta: &ast::Meta) -> Option<ast::Path> {
    match meta {
        ast::Meta::KeyValueMeta(one) => one.path(),
        ast::Meta::PathMeta(one) => one.path(),
        ast::Meta::TokenTreeMeta(one) => one.path(),
        _ => None,
    }
}

impl<'a> Walk<'a> {
    /// Notes the attributes of an item. They belong to `symbol`, if it is one.
    pub(crate) fn attributes(
        &mut self,
        item: &SyntaxNode,
        symbol: Option<usize>,
    ) -> Attributes<'a> {
        let mut found = Attributes::default();
        for (meta, is_conditional) in attributes_of(item) {
            let Some(name) = self.name_of_attribute(&meta) else { continue };
            if is_conditional { &mut found.sometimes } else { &mut found.names }.push(name);
            if name == "derive" {
                self.derives(&meta, symbol);
                continue;
            }
            if let Some(symbol) = symbol {
                self.decorate(symbol, name, meta.syntax().text_range(), self.args_of(&meta));
            }
            self.names_in(&meta);
        }
        found
    }

    fn decorate(&mut self, symbol: usize, name: &'a str, at: TextRange, args: Option<&'a str>) {
        let (at, _) = self.columns(at);
        let target_kind = self.facts.symbols[symbol].kind;
        self.facts.decorators.push(Decorator { symbol, target_kind, name, at, args });
    }

    pub(crate) fn has_attribute(&self, item: &SyntaxNode, wanted: &str) -> bool {
        attributes_of(item).iter().any(|(one, _)| self.name_of_attribute(one) == Some(wanted))
    }

    /// `tokio::test` of `#[tokio::test(flavor = "x")]`
    fn name_of_attribute(&self, meta: &ast::Meta) -> Option<&'a str> {
        match meta {
            ast::Meta::CfgMeta(_) => Some("cfg"),
            ast::Meta::CfgAttrMeta(_) => Some("cfg_attr"),
            _ => path_of(meta).map(|path| self.text_of(&path)),
        }
    }

    /// `rename = "a"` of `#[serde(rename = "a")]`
    fn args_of(&self, meta: &ast::Meta) -> Option<&'a str> {
        let text = self.text_of(meta);
        let args = text[text.find(['(', '=', '[', '{'])?..].trim_start_matches('=').trim_ascii();
        let args = args.strip_prefix('(').and_then(|args| args.strip_suffix(')')).unwrap_or(args);
        Some(args).filter(|args| !args.is_empty())
    }

    /// `linux.rs` of `#[path = "linux.rs"]`
    pub(crate) fn path_in(&self, meta: &ast::Meta) -> Option<&'a str> {
        let is_path = self.name_of_attribute(meta) == Some("path");
        self.args_of(meta).filter(|_| is_path).and_then(unquoted)
    }

    /// One for each name in `#[derive(Clone, serde::Serialize)]`.
    fn derives(&mut self, meta: &ast::Meta, symbol: Option<usize>) {
        let ast::Meta::TokenTreeMeta(meta) = meta else { return };
        let Some(tree) = meta.token_tree() else { return };
        self.tokens(tree.syntax(), Brackets::Words);
        let tokens = tree.syntax().children_with_tokens().filter_map(NodeOrToken::into_token);
        let tokens: Vec<_> = tokens.filter(|token| !is_comment(token.kind())).collect();
        for (at, token) in tokens.iter().enumerate() {
            let is_last = tokens.get(at + 1).is_none_or(|next| next.kind() != SyntaxKind::COLON);
            if let (SyntaxKind::IDENT, true, Some(symbol)) = (token.kind(), is_last, symbol) {
                let (name, _) = self.name_at(token.text_range());
                self.decorate(symbol, name, token.text_range(), None);
            }
        }
    }

    /// An attribute can be a macro of the project, and name others.
    fn names_in(&mut self, meta: &ast::Meta) {
        if let Some(path) = path_of(meta).filter(|path| !OF_RUST.contains(&self.text_of(path))) {
            self.path(&path, "value");
            if let ast::Meta::TokenTreeMeta(meta) = meta
                && let Some(tree) = meta.token_tree()
            {
                self.tokens(tree.syntax(), Brackets::Words);
                self.paths_in_texts(tree.syntax());
            }
        }
        if let ast::Meta::KeyValueMeta(meta) = meta {
            self.maybe(meta.expr().as_ref());
        }
    }

    /// `times` and `seconds` of `#[serde(with = "times::seconds")]`
    fn paths_in_texts(&mut self, tree: &SyntaxNode) {
        let tokens = tree.descendants_with_tokens().filter_map(NodeOrToken::into_token);
        let tokens: Vec<_> = tokens.filter(|token| !is_comment(token.kind())).collect();
        for of_three in tokens.windows(3) {
            let [key, equals, text] = of_three else { continue };
            let is_text = equals.kind() == SyntaxKind::EQ && text.kind() == SyntaxKind::STRING;
            if !is_text || !WITH_PATH.contains(&key.text()) {
                continue;
            }
            let Some(path) = unquoted(self.text(text.text_range())) else { continue };
            let is_name = |name: &str| {
                name.starts_with(|first: char| first.is_ascii_alphabetic() || first == '_')
                    && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            };
            if !path.split("::").all(is_name) {
                continue;
            }
            let mut start = text.text_range().start() + TextSize::of('"');
            let mut names = Vec::new();
            for name in path.split("::") {
                let range = TextRange::at(start, TextSize::of(name));
                names.push((name, range));
                start = range.end() + TextSize::of("::");
            }
            self.names(&names, "value");
        }
    }

    /// The function was just declared.
    pub(crate) fn test(&mut self, name: &'a str, attributes: &Attributes, lines: (u32, u32)) {
        if attributes.is_test() {
            self.facts.suites.push(Suite {
                name,
                line_start: lines.0,
                line_end: lines.1,
                parent: None,
                is_class: false,
                is_skipped: attributes.names.contains(&"ignore"),
                is_conditional: attributes.sometimes.contains(&"ignore"),
                framework: FRAMEWORK,
            });
        }
    }
}
