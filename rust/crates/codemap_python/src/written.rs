//! What annotations say about a value, so that linking finds the method behind
//! `store.save()`. Only what is certain is written down.

use codemap_facts::Way;
use ruff_python_ast::{Expr, ExprAttribute, Operator, Stmt, StmtClassDef, StmtFunctionDef};
use ruff_text_size::Ranged;

use crate::assigned::{Assigned, Source};
use crate::bound::{Bound, How};
use crate::names::Search;
use crate::walk::{AroundKind, Walk};

/// What a parameter, a variable or an attribute is.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Typed {
    pub(crate) way: Way,
    /// Where the names in it are looked up.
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
    pub(crate) fn typed_parameters(
        &self,
        function: &'a StmtFunctionDef,
        checked: &[&str],
    ) -> Vec<(&'a str, Typed)> {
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
            if !gets_value && !checked.contains(&name) {
                typed.push((name, written));
            }
        }
        typed
    }

    /// Behind `isinstance(store, Fast)`, the object is one of another class.
    pub(crate) fn checked_in(&self, body: &[Stmt]) -> Vec<&'a str> {
        let Some((first, last)) = body.first().zip(body.last()) else { return Vec::new() };
        let code = self.text(first.range().cover(last.range()));
        let asked = code.match_indices("isinstance(").map(|(at, start)| {
            let rest = code[at + start.len()..].trim_start();
            &rest[..rest.find(|c| !is_part_of_name(c) && c != '.').unwrap_or(rest.len())]
        });
        asked.collect()
    }

    /// The variables of a function, after its parameters. Each may use the ones before.
    pub(crate) fn add_typed_names(&mut self, body: &'a [Stmt]) {
        for (name, sources) in by_name(Assigned::names(body)) {
            let around = self.innermost();
            let is_open = around.bound.how(name) != Some(How::Variable)
                || around.parameters.contains(&name)
                || around.checked.contains(&name);
            if !is_open && let Some(typed) = self.type_of_all(&sources) {
                self.here().typed.push((name, typed));
            }
        }
    }

    /// The variables of a module, or those in the body of a class, that get one value and
    /// no annotation.
    pub(crate) fn note_values(&mut self, body: &'a [Stmt]) {
        let found = by_name(Assigned::names(body)).into_iter();
        let with_one = found.filter(|(_, sources)| matches!(sources[..], [Source::Value(_)]));
        self.here().values = with_one.map(|(name, _)| name).collect();
    }

    /// `self.repo = repo`, if all methods agree. A type in the body of the class goes
    /// first, and linking finds it.
    pub(crate) fn typed_members(&mut self, class: &'a StmtClassDef) -> Vec<(&'a str, Typed)> {
        let mut found = Vec::new();
        for method in class.body.iter().filter_map(Stmt::as_function_def_stmt) {
            let checked = self.checked_in(&method.body);
            let typed = self.typed_parameters(method, &checked);
            let bound =
                Bound::of_function(&method.parameters, method.type_params.as_deref(), &method.body);
            for (name, source) in Assigned::members(method) {
                let typed = match source {
                    Source::Written(annotation) => self.written_type(annotation),
                    Source::Value(Expr::Name(value)) if bound.how(&value.id).is_some() => typed
                        .iter()
                        .find(|(known, _)| **known == *value.id)
                        .map(|one| one.1.clone()),
                    Source::Value(value) if !uses_any(value, &bound) => self.type_of_value(value),
                    _ => None,
                };
                found.push((name, typed));
            }
        }
        let in_body = Bound::of(&class.body);
        let members = by_name(found).into_iter().filter(|(name, _)| in_body.how(name).is_none());
        members.filter_map(|(name, types)| Some((name, one_type(types)?))).collect()
    }

    fn type_of_all(&self, sources: &[Source<'a>]) -> Option<Typed> {
        let written = sources.iter().find_map(|source| match source {
            Source::Written(annotation) => Some(*annotation),
            _ => None,
        });
        if let Some(annotation) = written {
            return self.written_type(annotation);
        }
        one_type(sources.iter().map(|source| match source {
            Source::Value(value) => self.type_of_value(value),
            _ => None,
        }))
    }

    /// `Store()`, `store.repo`, `await load()`.
    pub(crate) fn type_of_value(&self, value: &Expr) -> Option<Typed> {
        let (way, scope) = self.way_to(value)?;
        Some(Typed { way, scope })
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
                let name = self.text(object.range());
                if self.around.iter().any(|around| around.checked.contains(&name)) {
                    return None;
                }
                if let Some(Typed { way, scope }) = self.typed_member(attribute) {
                    return Some((way, scope));
                }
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

    /// `self.repo` in a method of the class that gives it a value.
    fn typed_member(&self, attribute: &ExprAttribute) -> Option<Typed> {
        let object = self.text(attribute.value.as_name_expr()?.range());
        let class = self.class_of_own_object(object)?;
        let class = self.around.iter().find(|around| around.scope == class)?;
        let typed = class.typed.iter().find(|(name, _)| *name == attribute.attr.id)?;
        Some(typed.1.clone())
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

/// All that is said about one name, in the order of the first places.
fn by_name<'a, T>(found: Vec<(&'a str, T)>) -> Vec<(&'a str, Vec<T>)> {
    let mut names: Vec<(&str, Vec<T>)> = Vec::new();
    for (name, one) in found {
        match names.iter_mut().find(|(known, _)| *known == name) {
            Some((_, all)) => all.push(one),
            None => names.push((name, vec![one])),
        }
    }
    names
}

fn one_type(types: impl IntoIterator<Item = Option<Typed>>) -> Option<Typed> {
    let mut types = types.into_iter();
    let first = types.next()??;
    types.all(|one| one.as_ref() == Some(&first)).then_some(first)
}

/// Whether a value begins at a name of the function.
fn uses_any(value: &Expr, bound: &Bound) -> bool {
    match value {
        Expr::Name(name) => bound.how(&name.id).is_some(),
        Expr::Attribute(attribute) => uses_any(&attribute.value, bound),
        Expr::Call(call) => uses_any(&call.func, bound),
        Expr::Await(waiting) => uses_any(&waiting.value, bound),
        _ => true,
    }
}

fn is_part_of_name(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}
