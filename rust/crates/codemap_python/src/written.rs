//! What annotations say about a value, so that linking finds the method behind
//! `store.save()`. Only what is certain is written down.

use codemap_facts::Way;
use ruff_python_ast::{Expr, Operator, Stmt, StmtFunctionDef};
use ruff_text_size::Ranged;

use crate::bound::Bound;
use crate::names::Search;
use crate::walk::{AroundKind, Walk};

/// A parameter with an annotation.
#[derive(Clone)]
pub(crate) struct Typed {
    pub(crate) way: Way,
    /// Where its type is written.
    scope: u32,
}

/// Nothing in a project has these methods.
const BUILT_IN: [&str; 10] =
    ["str", "int", "bool", "float", "bytes", "list", "dict", "set", "tuple", "object"];

impl<'a> Walk<'a> {
    /// `Store`, `store.Store`, `"Store"` and `Store | None`.
    pub(crate) fn written_type(&self, annotation: &Expr) -> Option<Typed> {
        let name = match annotation {
            Expr::Name(_) | Expr::Attribute(_) => self.text(annotation.range()),
            Expr::StringLiteral(text) => self.inside_quotes(text.range()),
            Expr::BinOp(either) if either.op == Operator::BitOr => {
                return match (&*either.left, &*either.right) {
                    (one, Expr::NoneLiteral(_)) | (Expr::NoneLiteral(_), one) => {
                        self.written_type(one)
                    }
                    _ => None,
                };
            }
            Expr::Subscript(subscript) => {
                let of = self.text(subscript.value.range());
                let is_optional = matches!(of, "Optional" | "typing.Optional" | "t.Optional");
                return is_optional.then(|| self.written_type(&subscript.slice)).flatten();
            }
            _ => return None,
        };
        let is_name =
            name.split('.').all(|part| !part.is_empty() && part.chars().all(is_part_of_name));
        if !is_name || BUILT_IN.contains(&name) {
            return None;
        }
        match self.search(name.split('.').next().unwrap_or(name)) {
            Search::From(scope) => Some(Typed { way: Way::of_type(name), scope }),
            Search::Variable => None,
        }
    }

    /// What a call of the function gives. A decorator can make anything of it.
    pub(crate) fn written_result(&self, function: &StmtFunctionDef) -> Option<String> {
        let only_marks = function.decorator_list.iter().all(|decorator| {
            let name = self.parts_of(decorator).0;
            let name = name.rsplit('.').next().unwrap_or(name);
            matches!(name, "property" | "cached_property" | "staticmethod" | "classmethod")
        });
        let way = self.written_type(function.returns.as_ref().filter(|_| only_marks)?)?.way;
        if function.is_async { way.promised().to_json() } else { way.to_json() }
    }

    /// The parameters that keep the type that is written for them.
    pub(crate) fn typed_parameters(&self, function: &'a StmtFunctionDef) -> Vec<(&'a str, Typed)> {
        let StmtFunctionDef { parameters, body, type_params, .. } = function;
        // `def first[T](item: T)`
        let is_open = |annotation: &Expr| {
            let mut own = type_params.iter().flat_map(|params| &params.type_params);
            own.any(|param| param.name().id == self.text(annotation.range()))
        };
        let mut again = None;
        let mut typed = Vec::new();
        for parameter in parameters.iter().filter(|one| !one.is_variadic()) {
            let name = &*parameter.name().id;
            let written = parameter
                .annotation()
                .filter(|one| !is_open(one))
                .and_then(|one| self.written_type(one));
            let Some(written) = written else { continue };
            let gets_value = again.get_or_insert_with(|| Bound::of(body)).how(name).is_some();
            if !gets_value && !self.is_checked(name, body) {
                typed.push((name, written));
            }
        }
        typed
    }

    /// Behind `isinstance(store, Fast)`, the object is one of another class.
    fn is_checked(&self, name: &str, body: &[Stmt]) -> bool {
        let Some((first, last)) = body.first().zip(body.last()) else { return false };
        let code = self.text(first.range().cover(last.range()));
        code.match_indices("isinstance(").any(|(at, start)| {
            let rest = code[at + start.len()..].trim_ascii_start();
            rest.strip_prefix(name).is_some_and(|rest| !rest.starts_with(is_part_of_name))
        })
    }

    /// The way to the object of `store.repo.save()`, and the scope where it begins.
    /// Nothing if the names alone say it, as in `module.save()`.
    pub(crate) fn way_to_object(&self, called: &Expr) -> Option<(String, u32)> {
        let object = &called.as_attribute_expr()?.value;
        let (way, scope) = self.way_to(object).filter(|(way, _)| way.says_more())?;
        Some((way.to_json()?, scope))
    }

    fn way_to(&self, object: &Expr) -> Option<(Way, u32)> {
        match object {
            Expr::Name(name) if name.id != "super" => {
                let name = self.text(name.range());
                if let Some(class) = self.class_of_own_object(name) {
                    return Some((Way::of_own(class, name == "cls"), class));
                }
                match self.search(name) {
                    Search::From(scope) => Some((Way::of_name(name), scope)),
                    Search::Variable => {
                        let Typed { way, scope } = self.typed_parameter(name)?;
                        Some((way, scope))
                    }
                }
            }
            Expr::Attribute(attribute) => {
                let (way, scope) = self.way_to(&attribute.value)?;
                Some((way.member(self.text(attribute.attr.range())), scope))
            }
            Expr::Call(call) => {
                let (way, scope) = self.way_to(&call.func)?;
                Some((way.called(), scope))
            }
            Expr::Await(waiting) => {
                let (way, scope) = self.way_to(&waiting.value)?;
                Some((way.awaited(), scope))
            }
            _ => None,
        }
    }

    fn typed_parameter(&self, name: &str) -> Option<Typed> {
        let here = self.innermost();
        if here.inner.iter().any(|bound| bound.how(name).is_some()) {
            return None;
        }
        let mut functions = self.around.iter().rev().filter(|one| one.kind == AroundKind::Function);
        let around = functions.find(|around| around.bound.how(name).is_some())?;
        let typed = around.typed.iter().find(|(own, _)| *own == name)?;
        Some(typed.1.clone())
    }
}

fn is_part_of_name(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}
