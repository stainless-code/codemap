//! What a name means where it stands: a variable of the function, or something
//! that others can see.

use std::borrow::Cow;

use codemap_text::Position;
use ruff_python_ast::{Expr, ExprAttribute, ExprContext, ExprName, StringLiteral};
use ruff_text_size::{Ranged, TextRange};
use rustc_hash::FxHashMap;

use crate::bound::How;
use crate::offers::{listed_names, offers_of};
use crate::walk::{Around, AroundKind, Walk};
use codemap_facts::{Export, INTERNAL, ImportKind, ImportedName, Reference, Symbol};

/// What the search for a name finds in the function around it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Search {
    /// A variable of a function, a comprehension or a lambda.
    Variable,
    /// It begins in this scope, and may lead out of it.
    From(u32),
}

impl<'a> Walk<'a> {
    pub(crate) fn search(&self, name: &str) -> Search {
        let here = self.innermost();
        if self.is_of_inner(name) {
            return Search::Variable;
        }
        // A decorator, a default and an annotation don't see what the function binds.
        // Nor does `List = List` in a class see what it is about to bind.
        let is_outside = self.is_outside || self.new_member == Some(name);
        let first = self.around.len() - 1 - usize::from(is_outside);
        let is_outside = is_outside && here.bound.how(name).is_some();
        let start = if is_outside { self.around[first].scope } else { here.scope };
        match self.binder(name, first) {
            Some(around)
                if around.kind == AroundKind::Function
                    && around.bound.how(name) == Some(How::Variable) =>
            {
                Search::Variable
            }
            _ => Search::From(start),
        }
    }

    /// Whether a lambda or a comprehension around the place binds the name.
    pub(crate) fn is_of_inner(&self, name: &str) -> bool {
        self.innermost().inner.iter().any(|bound| bound.how(name).is_some())
    }

    /// What binds a name, from the inside out. A class shows its names only to
    /// itself, not to its methods.
    fn binder(&self, name: &str, first: usize) -> Option<&Around<'a>> {
        self.around[..=first].iter().enumerate().rev().find_map(|(at, around)| {
            let is_visible = around.kind != AroundKind::Class || at == first;
            let is_bound = !matches!(around.bound.how(name), None | Some(How::Elsewhere));
            (is_visible && is_bound).then_some(around)
        })
    }

    /// The class of an object, if the name is the first parameter of a method:
    /// `self`, or `cls`.
    pub(crate) fn class_of_own_object(&self, name: &str) -> Option<u32> {
        let first = self.around.len() - 1 - usize::from(self.is_outside);
        let around = self.binder(name, first)?;
        if around.receiver != Some(name) || self.search(name) != Search::Variable {
            return None;
        }
        let at = self.around.iter().position(|one| one.scope == around.scope)?;
        self.around[..at].last().map(|class| class.scope)
    }

    /// The class that `super()` begins above.
    pub(crate) fn class_around(&self) -> Option<u32> {
        let class = self.around.iter().rev().find(|around| around.kind == AroundKind::Class);
        class.map(|class| class.scope)
    }

    pub(crate) fn name(&mut self, name: &ExprName) {
        let is_write = name.ctx != ExprContext::Load;
        let text = self.text(name.range());
        self.note_name(text, name.range(), is_write);
        match self.modules_of(text).first() {
            Some(&module) if module != text => {
                self.import_parent(module, text);
                self.refer(text, name.range(), is_write);
            }
            _ => self.refer(text, name.range(), is_write),
        }
    }

    /// `a.b.c`: members, and the name or the module that they begin with.
    ///
    /// Gives whether it was all of it. If not, the object has to be looked at.
    pub(crate) fn attribute(&mut self, attribute: &ExprAttribute) -> bool {
        self.note_members(attribute);
        let mut parts = vec![attribute.attr.range()];
        let mut object = &*attribute.value;
        while let Expr::Attribute(inner) = object {
            parts.push(inner.attr.range());
            object = &inner.value;
        }
        let Expr::Name(root) = object else {
            self.member(attribute.attr.range());
            return false;
        };
        let modules = self.modules_of(&root.id).to_vec();
        if modules.is_empty() {
            self.member(attribute.attr.range());
            return false;
        }
        parts.reverse();
        let names: Vec<&str> = std::iter::once(root.range())
            .chain(parts.iter().copied())
            .map(|range| self.text(range))
            .collect();
        let shared = |module: &str| {
            module.split('.').zip(&names).take_while(|(part, name)| part == *name).count()
        };
        let is_whole = |module: &&&'a str| shared(module) == module.split('.').count();
        let whole = modules.iter().filter(is_whole).max_by_key(|module| module.len());
        let (known, length) = if let Some(&module) = whole {
            (module, shared(module))
        } else {
            // `import a.b` and then `a.c()`.
            let nearest = modules.iter().copied().max_by_key(|module| shared(module));
            let module = nearest.expect("there is one");
            let length = shared(module).max(1);
            let end = module.match_indices('.').nth(length - 1).map_or(module.len(), |(at, _)| at);
            let parent = &module[..end];
            self.import_parent(module, parent);
            (parent, length)
        };
        self.note_name(&root.id, root.range(), false);
        parts[length - 1..].iter().rev().for_each(|&range| self.member(range));
        let end = if length == 1 { root.end() } else { parts[length - 2].end() };
        self.refer(known, TextRange::new(root.start(), end), false);
        true
    }

    /// `a.b` and `a.c` for `a`, if it comes from `import a.b` and `import a.c`.
    fn modules_of(&self, name: &str) -> &[&'a str] {
        let first = self.around.len() - 1 - usize::from(self.is_outside);
        let is_variable = self.search(name) == Search::Variable;
        let around = if is_variable { None } else { self.binder(name, first) };
        around.map_or(&[], |around| around.bound.modules_of(name))
    }

    fn refer(&mut self, name: &'a str, range: TextRange, is_write: bool) {
        let first = name.split('.').next().unwrap_or(name);
        if let Search::From(scope) = self.search(first) {
            let kind = if self.is_annotation { "type" } else { "value" };
            self.push_reference(name, range, kind, scope, is_write);
        }
    }

    fn member(&mut self, range: TextRange) {
        let scope = self.innermost().scope;
        self.push_reference(self.text(range), range, "member", scope, false);
    }

    pub(crate) fn push_reference(
        &mut self,
        name: &'a str,
        range: TextRange,
        kind: &'static str,
        scope: u32,
        is_write: bool,
    ) {
        let (at, end) = self.columns(range);
        let taken = self.taken.get(&range.start()).filter(|_| kind != "member").copied();
        self.facts.references.push(Reference {
            name,
            at,
            end,
            kind,
            scope,
            is_write,
            is_qualifier: false,
            taken,
            receiver: None,
        });
    }

    /// The types that stand in quotes where Python takes any value, as in
    /// `Handler: TypeAlias = "Callable[[Event], None]"`.
    pub(crate) fn quoted_types(&mut self, typ: &'a Expr) {
        match typ {
            Expr::StringLiteral(text) => {
                text.value.iter().for_each(|part| self.quoted_annotation(part));
            }
            Expr::Subscript(subscript) if !is_literal(&subscript.value) => {
                self.quoted_types(&subscript.slice);
            }
            Expr::Tuple(tuple) => tuple.elts.iter().for_each(|one| self.quoted_types(one)),
            Expr::List(list) => list.elts.iter().for_each(|one| self.quoted_types(one)),
            Expr::BinOp(either) => {
                self.quoted_types(&either.left);
                self.quoted_types(&either.right);
            }
            _ => {}
        }
    }

    /// `"User"` in an annotation is the name `User`.
    pub(crate) fn quoted_annotation(&mut self, text: &StringLiteral) {
        let Ok(parsed) = ruff_python_parser::parse_string_annotation(self.source, text) else {
            return;
        };
        let was_quoted = std::mem::replace(&mut self.is_quoted, true);
        let mut open = vec![parsed.expr()];
        while let Some(expression) = open.pop() {
            match expression {
                Expr::Name(name) => self.name(name),
                Expr::Attribute(attribute) => {
                    if !self.attribute(attribute) {
                        open.push(&attribute.value);
                    }
                }
                Expr::Subscript(subscript) => {
                    open.push(&subscript.value);
                    if !is_literal(&subscript.value) {
                        open.push(&subscript.slice);
                    }
                }
                Expr::Tuple(tuple) => open.extend(&tuple.elts),
                Expr::List(list) => open.extend(&list.elts),
                Expr::BinOp(either) => open.extend([&*either.left, &*either.right]),
                _ => {}
            }
        }
        self.is_quoted = was_quoted;
    }

    /// What the module offers, once all its imports are known.
    pub(crate) fn add_exports(&mut self, body: &'a [ruff_python_ast::Stmt], is_package: bool) {
        let listed = listed_names(body);
        let is_listed =
            |name: &str| listed.as_ref().is_some_and(|listed| listed.names.contains(&name));
        // Somebody has said what the package offers.
        let passes_on = is_package && !listed.as_ref().is_some_and(|listed| listed.is_complete);
        for symbol in self.facts.symbols.iter_mut().filter(|symbol| symbol.scope == 0) {
            symbol.is_public = !symbol.name.starts_with('_') || is_listed(symbol.name);
            if let Some(listed) = listed.as_ref().filter(|_| symbol.name == "__all__") {
                symbol.value = Some(serde_json::json!(listed.names).to_string());
            }
        }
        let imported: FxHashMap<u32, &ImportedName> =
            self.facts.names.iter().map(|name| (name.start, name)).collect();
        let mut declared: FxHashMap<&str, Vec<&Symbol>> = FxHashMap::default();
        for symbol in self.facts.symbols.iter().filter(|symbol| symbol.scope == 0) {
            declared.entry(symbol.name).or_default().push(symbol);
        }
        let mut exports = Vec::new();
        for offer in offers_of(body) {
            let name = offer.name;
            for start in offer.imports {
                let Some(found) = imported.get(&start.to_u32()) else { continue };
                let import = &self.facts.imports[found.import];
                let is_module = found.name == "*" && name != "*";
                // `import a.b` binds `a`, not what is in it.
                let source = if is_module && import.source != name && found.local != name {
                    name.into()
                } else {
                    import.source.clone()
                };
                // `import a as a` says that others may take it from here.
                let is_said = found.name_at != found.at && found.name == found.local;
                let is_meant = is_listed(name)
                    || is_said
                    || passes_on
                        && !name.starts_with('_')
                        && in_own_package(self.path, &import.source).is_some();
                exports.push(Export {
                    name,
                    kind: if is_meant || name == "*" { "re-export" } else { INTERNAL },
                    at: found.at,
                    end: found.end,
                    source: Some(source),
                    imported: (!is_module).then_some(found.name),
                    is_type_only: import.is_type_only,
                });
            }
            let Some(start) = offer.own else { continue };
            let at = self.lines.position(start.to_u32());
            let Some(own) = declared.get(name) else { continue };
            // A name that gets a value twice has only one symbol.
            let symbol = own.iter().find(|one| one.name_at == at).unwrap_or(&own[0]);
            let is_type = symbol.kind == "type";
            exports.push(Export {
                name,
                kind: match symbol.is_public {
                    true if is_type => "type",
                    true => "value",
                    false => INTERNAL,
                },
                at: symbol.name_at,
                end: symbol.name_end,
                source: None,
                imported: None,
                is_type_only: is_type,
            });
        }
        if is_package {
            self.add_loaded_modules(&mut exports);
        }
        self.facts.exports = exports;
    }

    /// After `from .shapes import Point` in an `__init__.py`, the package has the
    /// name `shapes` too, although nobody has written it there.
    fn add_loaded_modules(&self, exports: &mut Vec<Export<'a>>) {
        for import in &self.facts.imports {
            let Cow::Borrowed(source) = import.source else { continue };
            if import.kind == ImportKind::Lazy || import.is_type_only {
                continue;
            }
            let Some(module) = in_own_package(self.path, source) else { continue };
            let name = module.split('.').next().unwrap_or(module);
            if name.is_empty() || exports.iter().any(|export| export.name == name) {
                continue;
            }
            let end = source.len() - module.len() + name.len();
            exports.push(Export {
                name,
                kind: INTERNAL,
                at: Position { line: import.line_start, column: 0 },
                end: 0,
                source: Some(source[..end].into()),
                imported: None,
                is_type_only: false,
            });
        }
    }
}

/// `a.b` for `.a.b`, or for `shop.a.b` in `shop/__init__.py`.
fn in_own_package<'a>(package: &str, source: &'a str) -> Option<&'a str> {
    if let Some(module) = source.strip_prefix('.') {
        return (!module.starts_with('.')).then_some(module);
    }
    let folder = package.rsplit_once('/')?.0;
    let starts = std::iter::once(0).chain(folder.match_indices('/').map(|(at, _)| at + 1));
    let mut names = starts.map(|start| folder[start..].replace('/', "."));
    names.find_map(|name| source.strip_prefix(&*name)?.strip_prefix('.'))
}

/// `Literal["a"]` holds texts, not names.
pub(crate) fn is_literal(value: &Expr) -> bool {
    match value {
        Expr::Name(name) => name.id == "Literal",
        Expr::Attribute(attribute) => attribute.attr.id == "Literal",
        _ => false,
    }
}
