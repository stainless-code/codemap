//! What `syn` reads in all Rust files of a folder, one line for each thing:
//! `file kind name first-line last-line`, with tabs between.

use std::path::{Path, PathBuf};

use proc_macro2::TokenTree;
use quote::ToTokens;
use syn::punctuated::Punctuated;
use syn::spanned::Spanned;
use syn::visit::{self, Visit};
use syn::{
    AttrStyle, Attribute, Expr, Field, Fields, FnArg, Item, Pat, Signature, Token, Type, UseTree,
    Visibility,
};

struct Walk<'a> {
    file: &'a str,
    /// The types and functions around.
    around: Vec<String>,
    /// `mod tests { … }`: those of the file that are open.
    modules: Vec<String>,
    /// In a trait: whether it is public. In an `impl`, that is written.
    of_type: Option<Option<bool>>,
}

fn text(node: &impl ToTokens) -> String {
    node.to_token_stream().to_string().replace([' ', '\n'], "").replace("r#", "")
}

/// Of the first attribute or word. A doc comment is an attribute, too.
fn first_line(node: &impl ToTokens) -> usize {
    let mut tokens = node.to_token_stream().into_iter().peekable();
    while let Some(token) = tokens.next() {
        let is_sign = matches!(&token, TokenTree::Punct(sign) if sign.as_char() == '#');
        let is_doc = is_sign && tokens.peek().is_some_and(|next| text(next).starts_with("[doc="));
        if !is_doc {
            return token.span().start().line;
        }
        tokens.next();
    }
    0
}

fn line(node: &impl Spanned) -> usize {
    node.span().start().line
}

/// `UnixStream` of `&mut UnixStream<'a>`
fn name_of(typ: &Type) -> String {
    match typ {
        Type::Path(path) => {
            path.path.segments.last().map(|one| text(&one.ident)).unwrap_or_default()
        }
        Type::Reference(inner) => name_of(&inner.elem),
        Type::Paren(inner) => name_of(&inner.elem),
        _ => "*".to_owned(),
    }
}

impl Walk<'_> {
    fn print(&self, kind: &str, name: &str, start: usize, end: usize) {
        println!("{}\t{kind}\t{name}\t{start}\t{end}", self.file);
    }

    fn declare(&self, kind: &str, name: &impl ToTokens, node: &impl ToTokens, attrs: &[Attribute]) {
        let start = first_line(node);
        let name = match self.around.last() {
            Some(outer) => format!("{outer}.{}", text(name)),
            None => text(name),
        };
        self.print(kind, &name, start, node.span().end().line);
        let is_shown =
            |one: &&Attribute| matches!(one.style, AttrStyle::Outer) && first_line(one) > 0;
        for one in attrs.iter().filter(is_shown) {
            // It may hold code: `#[schema(example = json!({}))]`.
            self.print("macro body", "", line(one), one.span().end().line);
            if one.path().is_ident("derive") {
                let all = one.parse_args_with(Punctuated::<syn::Path, Token![,]>::parse_terminated);
                for path in all.into_iter().flatten() {
                    let last = path.segments.last().expect("a path has a name");
                    self.print("attribute", &text(&last.ident), line(&last.ident), 0);
                }
            } else {
                self.print("attribute", &text(one.path()), line(one), 0);
            }
        }
    }

    fn function(
        &self,
        kind: &str,
        sig: &Signature,
        node: &impl ToTokens,
        attrs: &[Attribute],
        is_public: bool,
    ) {
        self.declare(kind, &sig.ident, node, attrs);
        if is_public {
            self.print("exported", &text(&sig.ident), line(&sig.ident), 0);
        }
        for param in &sig.inputs {
            if let FnArg::Typed(typed) = param {
                let name = match &*typed.pat {
                    Pat::Ident(name) => text(&name.ident),
                    other => text(other),
                };
                self.print(
                    "parameter",
                    &format!("{} {name}", text(&sig.ident)),
                    line(&typed.pat),
                    0,
                );
            }
        }
    }

    fn fields<'a>(&mut self, owner: &impl ToTokens, fields: impl Iterator<Item = &'a Field>) {
        self.around.push(text(owner));
        for field in fields {
            if let Some(name) = &field.ident {
                self.declare("property", name, field, &field.attrs);
            }
        }
        self.around.pop();
    }

    fn uses(&self, tree: &UseTree, before: &str, first_line: usize) {
        let print = |name: String| {
            let name = name.strip_suffix("::self").unwrap_or(&name);
            self.print("import", &self.from_the_top(name), first_line, 0);
        };
        match tree {
            UseTree::Path(path) => {
                self.uses(&path.tree, &format!("{before}{}::", text(&path.ident)), first_line);
            }
            UseTree::Name(name) => print(format!("{before}{}", text(&name.ident))),
            UseTree::Rename(name) => print(format!("{before}{}", text(&name.ident))),
            UseTree::Glob(_) => print(format!("{before}*")),
            UseTree::Group(group) => {
                group.items.iter().for_each(|one| self.uses(one, before, first_line));
            }
        }
    }

    /// `self::a` for `super::a` in `mod tests`, as the file would say it at its top.
    fn from_the_top(&self, path: &str) -> String {
        let mut modules = self.modules.clone();
        let mut rest = path;
        let is_own = rest.starts_with("super") || rest.starts_with("self");
        if modules.is_empty() || !is_own {
            return path.to_owned();
        }
        rest = rest.strip_prefix("self::").unwrap_or(rest);
        while let Some(after) = rest.strip_prefix("super::") {
            if modules.pop().is_none() {
                return rest.to_owned();
            }
            rest = after;
        }
        modules.insert(0, "self".to_owned());
        modules.push(rest.to_owned());
        modules.join("::")
    }

    fn inside(
        &mut self,
        name: String,
        of_type: Option<Option<bool>>,
        read: impl FnOnce(&mut Self),
    ) {
        self.around.push(name);
        let before = std::mem::replace(&mut self.of_type, of_type);
        read(self);
        self.of_type = before;
        self.around.pop();
    }
}

const fn is_public(vis: &Visibility) -> bool {
    matches!(vis, Visibility::Public(_))
}

impl<'ast> Visit<'ast> for Walk<'_> {
    fn visit_item(&mut self, item: &'ast Item) {
        match item {
            Item::Fn(it) => {
                // `impl Store { cfg_net! { fn bind() {} } }`
                let kind = if self.of_type.is_some() { "method" } else { "function" };
                self.function(kind, &it.sig, it, &it.attrs, is_public(&it.vis));
                self.inside(text(&it.sig.ident), None, |walk| visit::visit_item(walk, item));
                return;
            }
            Item::Impl(it) => {
                let name = name_of(&it.self_ty);
                let is_param = it.generics.type_params().any(|one| one.ident == name);
                if let (Some(of_trait), false) = (&it.trait_, is_param) {
                    let last = of_trait.0.segments.last().expect("a path has a name");
                    self.print("implements", &format!("{name} {}", text(&last.ident)), 0, 0);
                }
                self.inside(name, Some(None), |walk| visit::visit_item(walk, item));
                return;
            }
            Item::Trait(it) => {
                self.declare("trait", &it.ident, it, &it.attrs);
                let of_type = Some(Some(is_public(&it.vis)));
                self.inside(text(&it.ident), of_type, |walk| visit::visit_item(walk, item));
                return;
            }
            Item::Mod(it) if it.content.is_some() => {
                self.declare("module", &it.ident, it, &it.attrs);
                // Its items belong to no type.
                let around = std::mem::take(&mut self.around);
                let of_type = self.of_type.take();
                self.modules.push(text(&it.ident));
                visit::visit_item(self, item);
                self.modules.pop();
                self.around = around;
                self.of_type = of_type;
                return;
            }
            Item::Mod(it) => self.print("mod", &text(&it.ident), line(&it.ident), 0),
            Item::Struct(it) => {
                self.declare("struct", &it.ident, it, &it.attrs);
                if let Fields::Named(fields) = &it.fields {
                    self.fields(&it.ident, fields.named.iter());
                }
            }
            Item::Union(it) => {
                self.declare("union", &it.ident, it, &it.attrs);
                self.fields(&it.ident, it.fields.named.iter());
            }
            Item::Enum(it) => {
                self.declare("enum", &it.ident, it, &it.attrs);
                self.around.push(text(&it.ident));
                for one in &it.variants {
                    self.declare("variant", &one.ident, one, &one.attrs);
                }
                self.around.pop();
            }
            Item::Type(it) => self.declare("type", &it.ident, it, &it.attrs),
            Item::Const(it) if it.ident == "_" => {}
            Item::Const(it) => self.declare("const", &it.ident, it, &it.attrs),
            Item::Static(it) => self.declare("static", &it.ident, it, &it.attrs),
            Item::Macro(it) if it.mac.path.is_ident("macro_rules") => {
                if let Some(name) = &it.ident {
                    self.declare("macro", name, it, &it.attrs);
                    self.print("macro body", "", line(it), it.span().end().line);
                }
                return;
            }
            Item::ExternCrate(it) => self.print("import", &text(&it.ident), line(it), 0),
            Item::Use(it) => {
                self.uses(&it.tree, "", first_line(it));
            }
            _ => {}
        }
        visit::visit_item(self, item);
    }

    fn visit_impl_item_fn(&mut self, it: &'ast syn::ImplItemFn) {
        self.function("method", &it.sig, it, &it.attrs, is_public(&it.vis));
        self.inside(text(&it.sig.ident), None, |walk| visit::visit_impl_item_fn(walk, it));
    }

    fn visit_trait_item_fn(&mut self, it: &'ast syn::TraitItemFn) {
        let is_public = self.of_type.flatten() == Some(true);
        self.function("method", &it.sig, it, &it.attrs, is_public);
        self.inside(text(&it.sig.ident), None, |walk| visit::visit_trait_item_fn(walk, it));
    }

    fn visit_foreign_item_fn(&mut self, it: &'ast syn::ForeignItemFn) {
        self.function("function", &it.sig, it, &it.attrs, is_public(&it.vis));
    }

    fn visit_foreign_item_static(&mut self, it: &'ast syn::ForeignItemStatic) {
        self.declare("static", &it.ident, it, &it.attrs);
    }

    fn visit_foreign_item_type(&mut self, it: &'ast syn::ForeignItemType) {
        self.declare("type", &it.ident, it, &it.attrs);
    }

    fn visit_impl_item_type(&mut self, it: &'ast syn::ImplItemType) {
        self.declare("type", &it.ident, it, &it.attrs);
        visit::visit_impl_item_type(self, it);
    }

    fn visit_impl_item_const(&mut self, it: &'ast syn::ImplItemConst) {
        self.declare("const", &it.ident, it, &it.attrs);
        visit::visit_impl_item_const(self, it);
    }

    fn visit_trait_item_type(&mut self, it: &'ast syn::TraitItemType) {
        self.declare("type", &it.ident, it, &it.attrs);
        visit::visit_trait_item_type(self, it);
    }

    fn visit_trait_item_const(&mut self, it: &'ast syn::TraitItemConst) {
        self.declare("const", &it.ident, it, &it.attrs);
        visit::visit_trait_item_const(self, it);
    }

    fn visit_expr_method_call(&mut self, it: &'ast syn::ExprMethodCall) {
        self.print("call", &text(&it.method), line(&it.method), 0);
        visit::visit_expr_method_call(self, it);
    }

    fn visit_expr_call(&mut self, it: &'ast syn::ExprCall) {
        // `(visit)(node)` and `(self.visit)(node)`
        let called = match &*it.func {
            Expr::Paren(inner) => &*inner.expr,
            other => other,
        };
        if let Expr::Path(path) = called {
            let last = path.path.segments.last().expect("a path has a name");
            let is_value = path.path.segments.len() == 1
                && ["Some", "Ok", "Err"].iter().any(|one| last.ident == one);
            if !is_value {
                self.print("call", &text(&last.ident), line(&last.ident), 0);
            }
        } else if let Expr::Field(field) = called {
            self.print("call", &text(&field.member), line(&field.member), 0);
        }
        visit::visit_expr_call(self, it);
    }

    /// `cfg_rt! { mod task; }` and `assert_eq!(save(), 1)`: read as items or as
    /// expressions, if they are some. Codemap may read more.
    fn visit_macro(&mut self, it: &'ast syn::Macro) {
        let last = it.path.segments.last().expect("a path has a name");
        self.print("call", &format!("{}!", text(&last.ident)), line(&last.ident), 0);
        self.print("macro body", "", line(it), it.span().end().line);
        if let Ok(file) = syn::parse2::<syn::File>(it.tokens.clone()) {
            file.items.iter().for_each(|item| self.visit_item(item));
        } else if let Ok(args) = it.parse_body_with(Punctuated::<Expr, Token![,]>::parse_terminated)
        {
            args.iter().for_each(|one| self.visit_expr(one));
        }
    }

    fn visit_attribute(&mut self, _: &'ast Attribute) {}
}

fn files_in(folder: &Path, found: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    for path in entries.flatten().map(|entry| entry.path()) {
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if path.is_dir() && !name.starts_with('.') && name != "target" && !path.is_symlink() {
            files_in(&path, found);
        } else if name.ends_with(".rs") && path.is_file() {
            found.push(path);
        }
    }
}

fn read(root: &Path) {
    let mut files = Vec::new();
    files_in(root, &mut files);
    files.sort();
    for path in files {
        let Ok(source) = std::fs::read_to_string(&path) else { continue };
        let file = path.strip_prefix(root).expect("it is below").to_string_lossy();
        match syn::parse_file(&source) {
            Ok(parsed) => {
                Walk { file: &file, around: Vec::new(), modules: Vec::new(), of_type: None }
                    .visit_file(&parsed)
            }
            Err(_) => println!("{file}\tbroken\t\t0\t0"),
        }
    }
}

fn main() {
    let root = PathBuf::from(std::env::args().nth(1).expect("a folder"));
    // A long chain of calls goes deeper than the usual stack.
    let reader = std::thread::Builder::new().stack_size(1 << 30).spawn(move || read(&root));
    reader.expect("a thread").join().expect("it only prints");
}
