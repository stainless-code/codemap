//! Which functions `api.users.save` can only mean: those in the literals of
//! constants that nothing in the literal itself can replace.

use oxc::allocator::{Address, Box, UnstableAddress};
use oxc::ast::ast::{
    ArrayExpressionElement, AssignmentExpression, ClassBody, Declaration, Expression,
    ForInStatement, ForOfStatement, JSXElementName, JSXMemberExpressionObject, MemberExpression,
    ObjectExpression, ObjectProperty, ObjectPropertyKind, Program, PropertyKind, Statement, Super,
    TSClassImplements, TSInterfaceHeritage, TSTypeName, ThisExpression, UnaryExpression,
    UnaryOperator, UpdateExpression, VariableDeclarationKind,
};
use oxc::ast_visit::{Visit, walk};
use oxc::span::GetSpan;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::ast::{FunctionValue, binding_name, first_argument, identifier, unwrap_types};
use crate::context::Context;

pub(crate) type ObjectPaths<'a> = FxHashMap<Address, &'a str>;

pub(crate) fn object_paths<'a>(cx: &Context<'a>, program: &'a Program<'a>) -> ObjectPaths<'a> {
    let mut paths = ObjectPaths::default();
    for statement in &program.body {
        let declaration = match statement {
            Statement::ExportDeclaration(export) => &export.declaration,
            _ => match statement.as_declaration() {
                Some(declaration) => declaration,
                None => continue,
            },
        };
        let Declaration::VariableDeclaration(variables) = declaration else { continue };
        if variables.kind != VariableDeclarationKind::Const {
            continue;
        }
        for variable in &variables.declarations {
            let literal = variable.init.as_ref().and_then(|init| literal_of(cx, init));
            let (Some(name), Some(literal)) = (binding_name(&variable.id), literal) else {
                continue;
            };
            if holds_function(cx, literal) && is_object_written_here(cx, literal) {
                add_paths(cx, literal, name, &mut paths);
            }
        }
    }
    paths
}

fn add_paths<'a>(
    cx: &Context<'a>,
    literal: &'a ObjectExpression<'a>,
    holder: &'a str,
    paths: &mut ObjectPaths<'a>,
) {
    let mut uses = UsesOfThis::new(cx);
    for property in properties_of(literal) {
        if is_function(&property.value) && mentions_this(cx.text(property.value.span())) {
            uses.visit_expression(&property.value);
        }
    }
    if uses.may_replace {
        return;
    }
    let names: Vec<_> = properties_of(literal)
        .map(|property| cx.member_name(&property.key, property.computed))
        .collect();
    let last_at: FxHashMap<_, _> = names.iter().enumerate().map(|(at, name)| (*name, at)).collect();
    let repeated: FxHashSet<_> = names
        .iter()
        .enumerate()
        .filter(|(at, name)| last_at.get(*name) != Some(at))
        .map(|(_, name)| *name)
        .collect();
    let last_unknown = last_at.get(&None).copied().unwrap_or(0);
    for ((at, property), name) in properties_of(literal).enumerate().zip(&names) {
        let Some(name) = name else { continue };
        if name.contains('.') || repeated.contains(&Some(*name)) || at < last_unknown {
            continue;
        }
        let path = cx.arena.alloc_concat_strs_array([holder, ".", name]);
        if let Some(inside) = literal_of(cx, &property.value)
            && !uses.read.contains(name)
        {
            add_paths(cx, inside, path, paths);
        }
        if is_function(&property.value) && property.kind == PropertyKind::Init {
            paths.insert(property.unstable_address(), path);
        }
    }
}

fn is_function<'a>(value: &'a Expression<'a>) -> bool {
    FunctionValue::of(unwrap_types(value)).is_some()
}

/// The object in `{ … }` or `Object.freeze({ … })`.
pub(crate) fn literal_of<'a>(
    cx: &Context<'a>,
    value: &'a Expression<'a>,
) -> Option<&'a ObjectExpression<'a>> {
    match unwrap_types(value) {
        Expression::ObjectExpression(literal) => Some(literal),
        Expression::CallExpression(call) => {
            let callee = call.callee.as_member_expression()?;
            let is_freeze = identifier(callee.object()) == Some("Object")
                && cx.accessed_name(callee) == Some("freeze");
            if is_freeze { literal_of(cx, first_argument(&call.arguments)?) } else { None }
        }
        _ => None,
    }
}

fn properties_of<'a>(
    literal: &'a ObjectExpression<'a>,
) -> impl Iterator<Item = &'a Box<'a, ObjectProperty<'a>>> {
    literal.properties.iter().filter_map(|property| match property {
        ObjectPropertyKind::ObjectProperty(property) => Some(property),
        ObjectPropertyKind::SpreadProperty(_) => None,
    })
}

fn holds_function<'a>(cx: &Context<'a>, literal: &'a ObjectExpression<'a>) -> bool {
    properties_of(literal).any(|property| {
        is_function(&property.value)
            || literal_of(cx, &property.value).is_some_and(|inside| holds_function(cx, inside))
    })
}

fn is_written_here<'a>(cx: &Context<'a>, value: &'a Expression<'a>) -> bool {
    if let Some(literal) = literal_of(cx, value) {
        return is_object_written_here(cx, literal);
    }
    match unwrap_types(value) {
        Expression::BinaryExpression(_)
        | Expression::PrivateInExpression(_)
        | Expression::TemplateLiteral(_)
        | Expression::UnaryExpression(_) => true,
        Expression::Identifier(identifier) => identifier.name == "undefined",
        Expression::ArrayExpression(array) => array.elements.iter().all(|element| match element {
            ArrayExpressionElement::Elision(_) => true,
            element => element.as_expression().is_some_and(|element| is_written_here(cx, element)),
        }),
        node => node.is_literal() || is_function(node),
    }
}

fn is_object_written_here<'a>(cx: &Context<'a>, literal: &'a ObjectExpression<'a>) -> bool {
    literal.properties.iter().all(|property| match property {
        ObjectPropertyKind::ObjectProperty(property) => {
            cx.member_name(&property.key, property.computed) != Some("__proto__")
                && is_written_here(cx, &property.value)
        }
        ObjectPropertyKind::SpreadProperty(_) => false,
    })
}

/// Only a file that says `this` or `super` needs the walk.
fn mentions_this(text: &str) -> bool {
    use codemap_text::js::is_word;
    ["this", "super"].into_iter().any(|word| {
        text.match_indices(word).any(|(at, _)| {
            let before = text.as_bytes()[..at].last();
            let after = text.as_bytes().get(at + word.len());
            !before.is_some_and(|&byte| is_word(byte)) && !after.is_some_and(|&byte| is_word(byte))
        })
    })
}

/// How the functions of an object use the object.
struct UsesOfThis<'c, 'a> {
    cx: &'c Context<'a>,
    /// `this` leaves the function, or a property of it is written.
    may_replace: bool,
    read: FxHashSet<&'a str>,
    is_written: bool,
}

impl<'c, 'a> UsesOfThis<'c, 'a> {
    fn new(cx: &'c Context<'a>) -> Self {
        Self { cx, may_replace: false, read: FxHashSet::default(), is_written: false }
    }

    fn read_member(&mut self, name: &'a str) {
        self.may_replace |= self.is_written;
        self.read.insert(name);
    }

    /// `implements this.Shop` reads a member in ESTree.
    fn heritage(&mut self, name: &'a TSTypeName<'a>) {
        match name {
            TSTypeName::IdentifierReference(_) => {}
            TSTypeName::ThisExpression(_) => self.may_replace = true,
            TSTypeName::QualifiedName(name) => match &name.left {
                TSTypeName::ThisExpression(_) => self.read_member(name.right.name.as_str()),
                left => self.heritage(left),
            },
        }
    }

    fn with_written(&mut self, is_written: bool, visit: impl FnOnce(&mut Self)) {
        let before = std::mem::replace(&mut self.is_written, is_written);
        visit(self);
        self.is_written = before;
    }
}

impl<'a> Visit<'a> for UsesOfThis<'_, 'a> {
    fn visit_class_body(&mut self, _: &ClassBody<'a>) {}

    fn visit_this_expression(&mut self, _: &ThisExpression) {
        self.may_replace = true;
    }

    fn visit_super(&mut self, _: &Super) {
        self.may_replace = true;
    }

    /// `<this.Row>` counts as a name here.
    fn visit_jsx_element_name(&mut self, _: &JSXElementName<'a>) {}

    fn visit_jsx_member_expression_object(&mut self, _: &JSXMemberExpressionObject<'a>) {}

    fn visit_member_expression(&mut self, it: &MemberExpression<'a>) {
        let it = self.alloc(it);
        let is_this = matches!(it.object(), Expression::ThisExpression(_) | Expression::Super(_));
        if let Some(name) = self.cx.accessed_name(it).filter(|_| is_this) {
            self.read_member(name);
            return;
        }
        self.with_written(false, |uses| walk::walk_member_expression(uses, it));
    }

    fn visit_ts_class_implements(&mut self, it: &TSClassImplements<'a>) {
        let it = self.alloc(it);
        self.heritage(&it.expression);
        if let Some(given) = &it.type_arguments {
            self.visit_ts_type_parameter_instantiation(given);
        }
    }

    fn visit_ts_interface_heritage(&mut self, it: &TSInterfaceHeritage<'a>) {
        let it = self.alloc(it);
        self.heritage(&it.type_name);
        if let Some(given) = &it.type_arguments {
            self.visit_ts_type_parameter_instantiation(given);
        }
    }

    fn visit_assignment_expression(&mut self, it: &AssignmentExpression<'a>) {
        self.with_written(true, |uses| uses.visit_assignment_target(&it.left));
        self.visit_expression(&it.right);
    }

    fn visit_update_expression(&mut self, it: &UpdateExpression<'a>) {
        self.with_written(true, |uses| walk::walk_update_expression(uses, it));
    }

    fn visit_unary_expression(&mut self, it: &UnaryExpression<'a>) {
        let is_written = self.is_written || it.operator == UnaryOperator::Delete;
        self.with_written(is_written, |uses| walk::walk_unary_expression(uses, it));
    }

    fn visit_for_in_statement(&mut self, it: &ForInStatement<'a>) {
        self.with_written(true, |uses| uses.visit_for_statement_left(&it.left));
        self.visit_expression(&it.right);
        self.visit_statement(&it.body);
    }

    fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
        self.with_written(true, |uses| uses.visit_for_statement_left(&it.left));
        self.visit_expression(&it.right);
        self.visit_statement(&it.body);
    }
}
