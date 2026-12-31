//! What stands in a macro. Only the macro knows what becomes of it. But most take
//! code, `assert_eq!(save(), 1)` or `cfg_rt! { mod task; }`, so that is what is
//! tried first. Where it is none, every name in it counts as a use.

use ra_ap_syntax::ast::{self, AstNode};
use ra_ap_syntax::{NodeOrToken, SyntaxElement, SyntaxKind, SyntaxNode, SyntaxToken};

use crate::calls::unquoted;
use crate::docs::is_comment;
use crate::parse::parse;
use crate::paths::{Name, joined};
use crate::walk::Walk;

/// Macros in macros, each of which is read again.
const DEEPEST: u32 = 8;

/// What to put around the arguments, so that they can be read as code.
const AROUND: [(&str, &str); 3] =
    [("fn f() { f(", "\n); }"), ("fn f() {", "\n}"), ("fn f() { [", "\n]; }")];

/// What `name(…)` is where nobody can read code.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Brackets {
    Calls,
    /// In `#[arg(long, value_parser = number(1))]` only behind a `=`.
    Words,
}

impl<'a> Walk<'a> {
    pub(crate) fn macro_call(&mut self, call: &ast::MacroCall) {
        let Some(path) = call.path() else { return };
        self.path(&path, "value");
        if let Some(names) = self.segments(&path) {
            let (name, range) = *names.last().expect("a path has a name");
            self.mark_macro(name, call);
            let callee = joined(&names);
            self.add_call(format!("{callee}!"), range, None, false);
        }
        let Some(tree) = call.token_tree() else { return };
        self.arguments(tree.syntax());
    }

    fn arguments(&mut self, tree: &SyntaxNode) {
        let range = self.range(tree.text_range());
        let inner = range.start + 1..range.end.saturating_sub(1).max(range.start + 1);
        let Some(text) = self.source.get(inner.clone()) else { return };
        if text.trim_ascii().is_empty() {
            return;
        }
        if self.macros < DEEPEST {
            self.macros += 1;
            let is_read =
                self.as_items(text, inner.start) || self.as_expressions(text, inner.start);
            self.macros -= 1;
            if is_read {
                return;
            }
        }
        self.tokens(tree, Brackets::Calls);
    }

    fn as_items(&mut self, text: &str, start: usize) -> bool {
        const WORDS: [&str; 14] = [
            "fn ",
            "mod ",
            "use ",
            "struct ",
            "enum ",
            "impl",
            "trait ",
            "const ",
            "static ",
            "type ",
            "extern ",
            "macro_rules!",
            "pub",
            "#[",
        ];
        if !WORDS.iter().any(|word| text.contains(word)) {
            return false;
        }
        let parsed = parse(text);
        // A macro alone, `vec![1]`, is a value here.
        let is_item = parsed.is_valid()
            && items_of(&parsed.root).any(|item| !matches!(item, ast::Item::MacroCall(_)));
        if is_item {
            self.with_start(start, 0, |walk| walk.children(&parsed.root));
        }
        is_item
    }

    fn as_expressions(&mut self, text: &str, start: usize) -> bool {
        AROUND.iter().any(|(before, after)| {
            let parsed = parse(&format!("{before}{text}{after}"));
            let is_code = parsed.is_valid();
            if is_code
                && let Some(ast::Item::Fn(function)) = items_of(&parsed.root).next()
                && let Some(body) = function.body().and_then(|body| body.stmt_list())
            {
                self.with_start(start, before.len(), |walk| {
                    walk.block(|walk| {
                        // The call around them is no part of the file.
                        let call = body.syntax().descendants().find(|one| {
                            matches!(one.kind(), SyntaxKind::ARG_LIST | SyntaxKind::ARRAY_EXPR)
                        });
                        match call.filter(|_| before.len() > "fn f() {".len()) {
                            Some(list) => walk.children(&list),
                            None => walk.children(body.syntax()),
                        }
                    });
                });
            }
            is_code
        })
    }

    /// The tree that `read` gets begins at `start`, after `before` other characters.
    fn with_start(&mut self, start: usize, before: usize, read: impl FnOnce(&mut Self)) {
        let place = |size: usize| i64::try_from(size).expect("no file is that long");
        let outer = std::mem::replace(&mut self.start, place(start) - place(before));
        read(self);
        self.start = outer;
    }

    /// Each path is a use, and a call with brackets behind it. `$name` is one of the
    /// macro, `name:` a key.
    pub(crate) fn tokens(&mut self, tree: &SyntaxNode, brackets: Brackets) {
        let all: Vec<_> =
            tree.children_with_tokens().filter(|one| !is_comment(one.kind())).collect();
        let token = |at: usize| all.get(at).and_then(NodeOrToken::as_token);
        let kind = |at: usize| all.get(at).map(SyntaxElement::kind);
        let is_path = |at| [at, at + 1].iter().all(|&at| kind(at) == Some(SyntaxKind::COLON));
        let mut at = 0;
        while let Some(one) = all.get(at) {
            let NodeOrToken::Token(first) = one else {
                if let NodeOrToken::Node(inner) = one {
                    self.tokens(inner, brackets);
                }
                at += 1;
                continue;
            };
            let before = at.checked_sub(1).and_then(kind);
            let is_of_macro = before == Some(SyntaxKind::DOLLAR);
            // `$crate` is said by the `crate` alone.
            let is_crate = first.kind() == SyntaxKind::CRATE_KW;
            if !is_name(first) || is_of_macro && !is_crate {
                at += 1;
                continue;
            }
            let mut names = vec![self.name_at(first.text_range())];
            at += 1;
            // Here, `::` is two signs.
            while is_path(at) && token(at + 2).is_some_and(is_name) {
                names.push(self.name_at(all[at + 2].text_range()));
                at += 3;
            }
            let is_member = before == Some(SyntaxKind::DOT);
            let is_key = names.len() == 1
                && !is_member
                && matches!(kind(at), Some(SyntaxKind::COLON | SyntaxKind::EQ))
                && !is_path(at);
            let may_be_call = brackets == Brackets::Calls || before == Some(SyntaxKind::EQ);
            let is_called =
                may_be_call && all.get(at).is_some_and(|next| self.starts_with(next, "("));
            if is_member {
                self.refer(names[0].1, "member", false);
                if is_called {
                    self.add_call(format!("*.{}", names[0].0), names[0].1, None, true);
                }
            } else if !is_key {
                self.path_in_tokens(&names, is_called, kind(at) == Some(SyntaxKind::BANG));
            }
        }
    }

    fn path_in_tokens(&mut self, names: &[Name<'a>], is_called: bool, is_macro: bool) {
        self.names(names, "value");
        let (last, range) = *names.last().expect("it has one name at least");
        let is_word = matches!(last, "Some" | "Ok" | "Err" | "crate" | "self" | "super" | "Self");
        if (is_called || is_macro) && !is_word {
            let callee = joined(names);
            let callee = if is_macro { format!("{callee}!") } else { callee };
            self.add_call(callee, range, None, false);
        }
    }

    fn starts_with(&self, element: &SyntaxElement, sign: &str) -> bool {
        element.as_node().is_some_and(|node| self.text(node.text_range()).starts_with(sign))
    }

    fn mark_macro(&mut self, name: &'a str, call: &ast::MacroCall) {
        let range = call.syntax().text_range();
        let first = || {
            let tree = call.token_tree()?;
            let tokens = tree.syntax().children_with_tokens().filter_map(NodeOrToken::into_token);
            let text = tokens.into_iter().find(|token| token.kind() == SyntaxKind::STRING)?;
            unquoted(self.text(text.text_range()))
        };
        match name {
            "print" | "println" | "eprint" | "eprintln" | "dbg" => {
                self.mark("console", range, Some(name));
            }
            "panic" | "todo" | "unimplemented" | "unreachable" => {
                self.mark("throw", range, Some(name));
            }
            "env" | "option_env" => {
                if let Some(variable) = first() {
                    self.mark("process-env", range, Some(variable));
                }
            }
            _ => {}
        }
    }
}

fn items_of(root: &SyntaxNode) -> impl Iterator<Item = ast::Item> {
    root.children().filter_map(ast::Item::cast)
}

fn is_name(token: &SyntaxToken) -> bool {
    matches!(
        token.kind(),
        SyntaxKind::IDENT
            | SyntaxKind::CRATE_KW
            | SyntaxKind::SELF_KW
            | SyntaxKind::SUPER_KW
            | SyntaxKind::SELF_TYPE_KW
    )
}
