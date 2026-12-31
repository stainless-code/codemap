//! What code takes from a module that it has as one object: `a.name` after
//! `import * as a`, and `(await import("./a")).name`.

use codemap_js::oxc::ast::AstKind;
use codemap_js::oxc::ast::ast::{
    Argument, BindingPattern, CallExpression, Declaration, Expression, FormalParameters,
    ObjectPattern, Statement, TSImportTypeQualifier, TSLiteral, TSModuleBlock, TSType,
};
use codemap_js::oxc::semantic::{AstNode, AstNodes, NodeId, SymbolId};
use codemap_js::oxc::span::{GetSpan, Span};

use super::code::Code;

/// `a.name`, or `a` alone.
pub(super) struct Member {
    pub(super) name: Option<String>,
    pub(super) span: Span,
    /// `typeof a`
    pub(super) is_type: bool,
}

pub(super) enum TakenFrom {
    /// These and nothing else.
    Names(Vec<String>),
    /// Any of its values.
    Whole,
    /// `declare module "./a" { interface Box {} }`
    Adds(Vec<String>),
    /// `vi.mock("./a")` and other calls that only name it.
    Mention,
}

/// Calls that take an object and the name of its member: `vi.spyOn(a, "name")`.
const BY_NAME: [&str; 4] = ["spyOn", "spyOnProperty", "replaceProperty", "stub"];

impl Code<'_, '_> {
    /// What the code takes from the object that it calls by this name.
    pub(super) fn members_of(&self, symbol: SymbolId) -> Vec<Member> {
        let (nodes, scoping) = (self.semantic().nodes(), self.semantic().scoping());
        let references = scoping.get_resolved_references(symbol);
        let mut members: Vec<Member> = references
            .map(|reference| {
                let node = reference.node_id();
                let span = nodes.kind(node).span();
                let parent = nodes.parent_kind(node);
                let name = member_name(parent, span).or_else(|| match parent {
                    AstKind::JSXMemberExpression(member) => Some(member.property.name.to_string()),
                    AstKind::TSQualifiedName(name) => Some(name.right.name.to_string()),
                    AstKind::CallExpression(call) => named_in_call(call, span),
                    _ => None,
                });
                Member { name, span, is_type: matches!(parent, AstKind::TSTypeQuery(_)) }
            })
            .collect();
        members.sort_by_key(|member| member.span.start);
        members
    }

    /// `at` is in the text that names the module.
    pub(super) fn taken_from(&self, at: u32) -> TakenFrom {
        let nodes = self.semantic().nodes();
        let texts = nodes.iter().filter(|node| {
            let span = node.kind().span();
            matches!(node.kind(), AstKind::StringLiteral(_) | AstKind::TemplateLiteral(_))
                && span.start <= at
                && at <= span.end
        });
        let Some(mut text) = texts.last().map(AstNode::id) else { return TakenFrom::Mention };
        while matches!(nodes.parent_kind(text), AstKind::BinaryExpression(_)) {
            text = nodes.parent_id(text);
        }
        let parent = nodes.parent_id(text);
        match nodes.kind(parent) {
            AstKind::TSImportType(it) => match &it.qualifier {
                Some(name) => TakenFrom::Names(vec![first_name(name)]),
                None => self.member_of_type(parent),
            },
            AstKind::ImportExpression(_) => self.taken_from_value(parent, true),
            AstKind::CallExpression(call) if is_require(call) => {
                self.taken_from_value(parent, false)
            }
            AstKind::TSExternalModuleDeclaration(it) => {
                TakenFrom::Adds(it.body.as_ref().map_or_else(Vec::new, |body| names_in(body)))
            }
            _ => TakenFrom::Mention,
        }
    }

    /// `typeof import("./a")["name"]`
    fn member_of_type(&self, import: NodeId) -> TakenFrom {
        let nodes = self.semantic().nodes();
        let mut node = import;
        loop {
            node = nodes.parent_id(node);
            match nodes.kind(node) {
                AstKind::TSTypeQuery(_) | AstKind::TSParenthesizedType(_) => {}
                AstKind::TSIndexedAccessType(it) => {
                    let is_object =
                        it.object_type.span().contains_inclusive(nodes.kind(import).span());
                    let name = match &it.index_type {
                        TSType::TSLiteralType(it) => match &it.literal {
                            TSLiteral::StringLiteral(name) => name.value.as_str(),
                            _ => None,
                        },
                        _ => None,
                    };
                    return match name.filter(|_| is_object) {
                        Some(name) => TakenFrom::Names(vec![name.to_owned()]),
                        None => TakenFrom::Whole,
                    };
                }
                _ => return TakenFrom::Whole,
            }
        }
    }

    fn taken_from_value(&self, value: NodeId, mut is_promise: bool) -> TakenFrom {
        let nodes = self.semantic().nodes();
        let mut node = value;
        loop {
            let span = nodes.kind(node).span();
            node = nodes.parent_id(node);
            let kind = nodes.kind(node);
            match kind {
                AstKind::ParenthesizedExpression(_) | AstKind::TSNonNullExpression(_) => {}
                AstKind::AwaitExpression(_) => is_promise = false,
                AstKind::ExpressionStatement(_) => return TakenFrom::Names(Vec::new()),
                AstKind::UnaryExpression(it) if it.operator.is_void() => {
                    return TakenFrom::Names(Vec::new());
                }
                AstKind::StaticMemberExpression(it) if is_promise => {
                    let is_then = it.property.name == "then";
                    return self
                        .taken_in_then(nodes, node)
                        .filter(|_| is_then)
                        .unwrap_or(TakenFrom::Whole);
                }
                AstKind::VariableDeclarator(it) if !is_promise => {
                    let declaration = nodes.parent_id(node);
                    let is_exported =
                        matches!(nodes.parent_kind(declaration), AstKind::ExportDeclaration(_));
                    return match &it.id {
                        BindingPattern::BindingIdentifier(_) if is_exported => TakenFrom::Whole,
                        pattern => self.taken_by(pattern),
                    };
                }
                _ if is_promise => return TakenFrom::Whole,
                _ => {
                    return member_name(kind, span)
                        .map_or(TakenFrom::Whole, |name| TakenFrom::Names(vec![name]));
                }
            }
        }
    }

    /// `.then((a) => a.name)`
    fn taken_in_then(&self, nodes: &AstNodes, then: NodeId) -> Option<TakenFrom> {
        let AstKind::CallExpression(call) = nodes.parent_kind(then) else { return None };
        if !call.callee.span().contains_inclusive(nodes.kind(then).span()) {
            return None;
        }
        let parameters: &FormalParameters = match call.arguments.first()? {
            Argument::ArrowFunctionExpression(it) => &it.params,
            Argument::FunctionExpression(it) => &it.params,
            _ => return None,
        };
        let first = parameters.items.first();
        Some(first.map_or_else(|| TakenFrom::Names(Vec::new()), |it| self.taken_by(&it.pattern)))
    }

    fn taken_by(&self, pattern: &BindingPattern) -> TakenFrom {
        let names = match pattern {
            BindingPattern::ObjectPattern(it) => names_of(it),
            BindingPattern::BindingIdentifier(it) => {
                self.members_of(it.symbol_id()).into_iter().map(|member| member.name).collect()
            }
            _ => None,
        };
        names.map_or(TakenFrom::Whole, |mut names| {
            names.sort_unstable();
            names.dedup();
            TakenFrom::Names(names)
        })
    }
}

/// `a.name` and `a["name"]`, where `a` is at `object`.
fn member_name(parent: AstKind, object: Span) -> Option<String> {
    match parent {
        AstKind::StaticMemberExpression(it) if it.object.span() == object => {
            Some(it.property.name.to_string())
        }
        AstKind::ComputedMemberExpression(it) if it.object.span() == object => {
            match &it.expression {
                Expression::StringLiteral(name) => name.value.as_str().map(str::to_owned),
                _ => None,
            }
        }
        _ => None,
    }
}

fn named_in_call(call: &CallExpression, object: Span) -> Option<String> {
    let callee = match &call.callee {
        Expression::StaticMemberExpression(it) => &it.property.name,
        Expression::Identifier(it) => &it.name,
        _ => return None,
    };
    let [first, Argument::StringLiteral(name), ..] = call.arguments.as_slice() else { return None };
    let is_it = first.span() == object && BY_NAME.contains(&callee.as_str());
    name.value.as_str().filter(|_| is_it).map(str::to_owned)
}

fn is_require(call: &CallExpression) -> bool {
    matches!(&call.callee, Expression::Identifier(name) if name.name == "require")
}

fn first_name(name: &TSImportTypeQualifier) -> String {
    match name {
        TSImportTypeQualifier::Identifier(name) => name.name.to_string(),
        TSImportTypeQualifier::QualifiedName(name) => first_name(&name.left),
    }
}

/// Nothing for `{ a, ...rest }` and `{ [key]: a }`.
fn names_of(pattern: &ObjectPattern) -> Option<Vec<String>> {
    if pattern.rest.is_some() {
        return None;
    }
    let names =
        pattern.properties.iter().map(|it| it.key.static_name()?.as_str().map(str::to_owned));
    names.collect()
}

/// What a `declare module` declares.
fn names_in(body: &TSModuleBlock) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for statement in &body.body {
        let declaration = match statement {
            Statement::ExportDeclaration(it) => Some(&it.declaration),
            statement => statement.as_declaration(),
        };
        if let Some(Declaration::VariableDeclaration(it)) = declaration {
            let all = it.declarations.iter().flat_map(|one| one.id.get_binding_identifiers());
            names.extend(all.map(|id| id.name.to_string()));
        }
        names.extend(declaration.and_then(Declaration::id).map(|id| id.name.to_string()));
    }
    names.sort_unstable();
    names.dedup();
    names
}
