//! One file: what its statements declare, and what each of them uses.

use codemap_js::Source;
use codemap_js::oxc::ast::AstKind;
use codemap_js::oxc::ast::ast::{
    AssignmentTarget, Class, Declaration, Expression, MemberExpression, Program, Statement,
};
use codemap_js::oxc::semantic::{
    AstNode, AstNodes, NodeId, Semantic, SemanticBuilder, SymbolFlags, SymbolId,
};
use codemap_js::oxc::span::{GetSpan, Span};
use codemap_text::js;
use rustc_hash::{FxHashMap, FxHashSet};

/// A name that the code uses, and that isn't declared inside of a function or a
/// block around it.
#[expect(clippy::struct_excessive_bools, reason = "each says something of its own")]
pub(super) struct Use<'a> {
    pub(super) name: &'a str,
    /// Nothing for a name that the file doesn't declare, such as `fetch`.
    pub(super) symbol: Option<SymbolId>,
    pub(super) span: Span,
    /// The place of the statement in the file.
    pub(super) statement: usize,
    /// Only the compiler looks at it.
    pub(super) is_type: bool,
    /// The type of a value.
    pub(super) is_typeof: bool,
    pub(super) is_write: bool,
    /// Not only when somebody calls a function.
    pub(super) is_while_loading: bool,
    /// `export { a }`
    pub(super) is_export: bool,
}

/// What JSX a piece of code has.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct JsxIn {
    pub(super) has_any: bool,
    /// `<></>`, which becomes a call with one more name.
    pub(super) has_fragment: bool,
}

pub(super) struct Code<'s, 'a> {
    pub(super) path: &'s str,
    pub(super) source: &'s Source<'a>,
    pub(super) uses: Vec<Use<'a>>,
    /// With the decorators in front of `export`.
    pub(super) statements: Vec<Span>,
    semantic: Semantic<'a>,
}

impl<'s, 'a> Code<'s, 'a> {
    pub(super) fn of(path: &'s str, source: &'s Source<'a>) -> Self {
        source.walk(|program| {
            let semantic = SemanticBuilder::new().with_build_nodes(true).build(program).semantic;
            let statements: Vec<Span> = program.body.iter().map(whole_span).collect();
            let uses = uses_in(&semantic, &statements);
            Self { path, source, uses, statements, semantic }
        })
    }

    pub(super) const fn program(&self) -> &'a Program<'a> {
        self.source.program
    }

    pub(super) const fn text(&self) -> &'a str {
        self.source.text
    }

    pub(super) fn line(&self, at: u32) -> u32 {
        self.source.lines.line(at)
    }

    /// What the file itself calls `name`: a declaration or an import.
    pub(super) fn find(&self, name: &str) -> Option<SymbolId> {
        let scoping = self.semantic.scoping();
        let names = scoping.get_bindings(scoping.root_scope_id());
        names.iter().find(|(own, _)| own.as_str() == name).map(|(_, symbol)| *symbol)
    }

    pub(super) fn name(&self, symbol: SymbolId) -> &str {
        self.semantic.scoping().symbol_name(symbol)
    }

    pub(super) fn is_import(&self, symbol: SymbolId) -> bool {
        self.flags(symbol).intersects(SymbolFlags::Import | SymbolFlags::TypeImport)
    }

    pub(super) fn is_only_a_type(&self, symbol: SymbolId) -> bool {
        let flags = self.flags(symbol);
        flags.intersects(SymbolFlags::TypeAlias | SymbolFlags::Interface)
            && !flags.intersects(SymbolFlags::Value)
    }

    /// It is there before any code of its file runs.
    pub(super) fn is_function(&self, symbol: SymbolId) -> bool {
        self.flags(symbol).contains(SymbolFlags::Function)
    }

    fn flags(&self, symbol: SymbolId) -> SymbolFlags {
        self.semantic.scoping().symbol_flags(symbol)
    }

    /// Several for the overloads of a function, or a type and a value of one name.
    pub(super) fn statements_of(&self, symbol: SymbolId) -> Vec<usize> {
        let nodes = self.semantic.nodes();
        let declarations = self.semantic.scoping().symbol_declarations(symbol);
        let mut all: Vec<usize> = declarations
            .filter_map(|node| statement_at(&self.statements, nodes.kind(node).span().start))
            .collect();
        all.sort_unstable();
        all.dedup();
        all
    }

    /// The names that a statement declares for the whole file.
    pub(super) fn declared_in(&self, statement: usize) -> Vec<SymbolId> {
        let scoping = self.semantic.scoping();
        let mut all: Vec<SymbolId> = scoping
            .get_bindings(scoping.root_scope_id())
            .iter()
            .map(|(_, symbol)| *symbol)
            .filter(|symbol| self.statements_of(*symbol).contains(&statement))
            .collect();
        all.sort_unstable();
        all
    }

    /// The first node of this kind in `place`.
    pub(super) fn find_node(
        &self,
        place: Span,
        is_it: impl Fn(&AstKind<'a>) -> bool,
    ) -> Option<Span> {
        self.find_kind(place, is_it).map(|kind| kind.span())
    }

    pub(super) fn find_kind(
        &self,
        place: Span,
        is_it: impl Fn(&AstKind<'a>) -> bool,
    ) -> Option<AstKind<'a>> {
        let kinds = self.semantic.nodes().iter().map(AstNode::kind);
        kinds.filter(|kind| place.contains_inclusive(kind.span())).find(is_it)
    }

    pub(super) fn jsx_in(&self, takes_part: impl Fn(usize) -> bool) -> JsxIn {
        let mut all = JsxIn::default();
        for node in self.semantic.nodes().iter() {
            let is_fragment = matches!(node.kind(), AstKind::JSXFragment(_));
            if (is_fragment || matches!(node.kind(), AstKind::JSXElement(_)))
                && statement_at(&self.statements, node.kind().span().start).is_some_and(&takes_part)
            {
                all.has_any = true;
                all.has_fragment |= is_fragment;
            }
        }
        all
    }

    pub(super) fn first_jsx(&self, place: Span) -> Option<Span> {
        self.find_node(place, |kind| {
            matches!(kind, AstKind::JSXElement(_) | AstKind::JSXFragment(_))
        })
    }

    /// All comments at the top, where a pragma can stand.
    pub(super) fn comments_at_top(&self) -> String {
        let first = self.statements.first().map_or(u32::MAX, |first| first.start);
        let comments = self.program().comments.iter().filter(|it| it.span.start < first);
        let texts: Vec<_> = comments.map(|it| it.content_span().source_text(self.text())).collect();
        texts.join("\n")
    }

    pub(super) const fn semantic(&self) -> &Semantic<'a> {
        &self.semantic
    }

    /// A `this` that no function and no class has as its own.
    pub(super) fn own_this(&self, place: Span) -> Option<Span> {
        let nodes = self.semantic.nodes();
        let is_own = |kind: AstKind| {
            matches!(
                kind,
                AstKind::Function(_) | AstKind::Class(_) | AstKind::TSNamespaceDeclaration(_)
            )
        };
        let found = nodes.iter().find(|node| {
            matches!(node.kind(), AstKind::ThisExpression(_))
                && place.contains_inclusive(node.kind().span())
                && !nodes.ancestor_kinds(node.id()).any(is_own)
        });
        found.map(|node| node.kind().span())
    }

    /// The first call or decorator that runs while the file loads, and may do anything.
    pub(super) fn computes(&self, statement: usize) -> Option<&'a str> {
        const HARMLESS: [&str; 12] = [
            "Map", "Set", "WeakMap", "WeakSet", "Symbol", "Object", "Array", "RegExp", "Math",
            "Number", "String", "BigInt",
        ];
        let nodes = self.semantic.nodes();
        let place = self.statements[statement];
        let is_harmless = |callee: &Expression| {
            let mut object = callee;
            while let Expression::StaticMemberExpression(member) = object {
                object = &member.object;
            }
            matches!(object, Expression::Identifier(name)
                if HARMLESS.contains(&name.name.as_str()) && self.find(&name.name).is_none())
        };
        let mut calls = nodes.iter().filter(|node| {
            let runs = match node.kind() {
                AstKind::CallExpression(call) => !is_harmless(&call.callee),
                AstKind::NewExpression(new) => !is_harmless(&new.callee),
                AstKind::AwaitExpression(_)
                | AstKind::TaggedTemplateExpression(_)
                | AstKind::Decorator(_) => true,
                _ => false,
            };
            let span = node.kind().span();
            runs && place.contains_inclusive(span) && !waits_for_a_call(nodes, node.id(), span)
        });
        let text = calls.next()?.kind().span().source_text(self.text());
        Some(js::trim_end(text.split('\n').next().unwrap_or(text)))
    }

    /// `Button.displayName = "Button"`: a statement that only completes what
    /// another one declares.
    pub(super) fn completes(&self, statement: usize) -> Option<SymbolId> {
        let Statement::ExpressionStatement(it) = &self.program().body[statement] else {
            return None;
        };
        let Expression::AssignmentExpression(it) = &it.expression else { return None };
        if !matches!(it.left, AssignmentTarget::StaticMemberExpression(_)) {
            return None;
        }
        let mut object = it.left.as_member_expression().map(MemberExpression::object)?;
        while let Expression::StaticMemberExpression(member) = object {
            object = &member.object;
        }
        let Expression::Identifier(name) = object else { return None };
        self.find(&name.name).filter(|symbol| !self.is_import(*symbol))
    }

    /// Everything in the file that may be read while it loads: what its statements
    /// use, and what the functions use that they may call.
    pub(super) fn needed_while_loading(&self, takes_part: impl Fn(usize) -> bool) -> Vec<&Use<'a>> {
        let first = self.values().filter(|it| it.is_while_loading && takes_part(it.statement));
        self.with_calls(first.collect())
    }

    /// What a call of these functions may read.
    pub(super) fn needed_by(&self, symbols: &[SymbolId]) -> Vec<&Use<'a>> {
        let statements: Vec<usize> =
            symbols.iter().flat_map(|symbol| self.statements_of(*symbol)).collect();
        let inner = self.values().filter(|it| statements.contains(&it.statement));
        self.with_calls(inner.collect())
    }

    fn values(&self) -> impl Iterator<Item = &Use<'a>> {
        self.uses.iter().filter(|it| is_value(it))
    }

    fn with_calls<'u>(&'u self, mut needed: Vec<&'u Use<'a>>) -> Vec<&'u Use<'a>> {
        let behind = |it: &&Use| -> Vec<usize> {
            let own = it.symbol.filter(|symbol| !self.is_import(*symbol));
            own.map_or_else(Vec::new, |symbol| self.statements_of(symbol))
        };
        let mut open: Vec<usize> = needed.iter().flat_map(behind).collect();
        let mut called = vec![false; self.statements.len()];
        while let Some(statement) = open.pop() {
            if std::mem::replace(&mut called[statement], true) {
                continue;
            }
            let start = self.uses.partition_point(|it| it.statement < statement);
            let own = self.uses[start..].iter().take_while(|it| it.statement == statement);
            let inner: Vec<&Use> = own.filter(|it| is_value(it) && !it.is_while_loading).collect();
            open.extend(inner.iter().flat_map(behind));
            needed.extend(inner);
        }
        needed
    }

    /// The first statement that reads one of these while the file loads, also
    /// through a function that it may call.
    pub(super) fn first_reader(&self, symbols: &[SymbolId]) -> Option<usize> {
        if symbols.is_empty() {
            return None;
        }
        let mut declared: FxHashMap<usize, Vec<SymbolId>> = FxHashMap::default();
        let scoping = self.semantic.scoping();
        for symbol in scoping.iter_bindings_in(scoping.root_scope_id()) {
            for at in self.statements_of(symbol) {
                declared.entry(at).or_default().push(symbol);
            }
        }
        let mut callers: FxHashMap<SymbolId, Vec<usize>> = FxHashMap::default();
        for it in self.values().filter(|it| !it.is_while_loading) {
            if let Some(symbol) = it.symbol {
                callers.entry(symbol).or_default().push(it.statement);
            }
        }
        // Whoever uses one of these may read one of `symbols`.
        let mut ways: FxHashSet<SymbolId> = symbols.iter().copied().collect();
        let mut open = symbols.to_vec();
        while let Some(symbol) = open.pop() {
            for at in callers.remove(&symbol).unwrap_or_default() {
                let new = declared.remove(&at).unwrap_or_default();
                open.extend(new.into_iter().filter(|own| ways.insert(*own)));
            }
        }
        let mut loading = self.values().filter(|it| it.is_while_loading);
        let first = loading.find(|it| it.symbol.is_some_and(|own| ways.contains(&own)));
        first.map(|it| it.statement)
    }
}

const fn is_value(it: &Use) -> bool {
    !it.is_type && !it.is_export
}

fn statement_at(statements: &[Span], at: u32) -> Option<usize> {
    let after = statements.partition_point(|span| span.end <= at);
    statements.get(after).filter(|span| span.start <= at).map(|_| after)
}

/// `@decorator export class A {}` starts with the decorator.
fn whole_span(statement: &Statement) -> Span {
    let span = statement.span();
    let class = match statement {
        Statement::ExportDeclaration(it) => match &it.declaration {
            Declaration::ClassDeclaration(class) => Some(class),
            _ => None,
        },
        _ => None,
    };
    let first = class.and_then(|class| first_decorator(class));
    Span::new(first.map_or(span.start, |start| start.min(span.start)), span.end)
}

fn first_decorator(class: &Class) -> Option<u32> {
    class.decorators.first().map(|decorator| decorator.span.start)
}

/// `typeof a` and `typeof a.b`
fn is_typeof(nodes: &AstNodes, name: NodeId) -> bool {
    let mut around =
        nodes.ancestor_kinds(name).skip_while(|it| matches!(it, AstKind::TSQualifiedName(_)));
    matches!(around.next(), Some(AstKind::TSTypeQuery(_)))
}

/// The type of a parameter or a field in a class with decorators. With
/// `emitDecoratorMetadata`, the program has it as a value, and frameworks read it.
fn is_metadata(nodes: &AstNodes, id: NodeId) -> bool {
    let mut around = nodes.ancestor_kinds(id);
    let is_whole_type = matches!(around.next(), Some(AstKind::TSTypeReference(_)))
        && matches!(around.next(), Some(AstKind::TSTypeAnnotation(_)));
    is_whole_type
        && around.take_while(|kind| !matches!(kind, AstKind::FunctionBody(_))).any(
            |kind| match kind {
                AstKind::FormalParameter(it) => !it.decorators.is_empty(),
                AstKind::PropertyDefinition(it) => !it.decorators.is_empty(),
                AstKind::MethodDefinition(it) => !it.decorators.is_empty(),
                AstKind::Class(it) => !it.decorators.is_empty(),
                _ => false,
            },
        )
}

/// Whether the node is in a function that isn't called right there. A decorator
/// runs with its class, also at a method.
fn waits_for_a_call(nodes: &AstNodes, id: NodeId, place: Span) -> bool {
    let mut is_in_decorator = false;
    nodes.ancestors(id).any(|node| {
        match node.kind() {
            AstKind::Decorator(_) => is_in_decorator = true,
            AstKind::Class(_) => is_in_decorator = false,
            _ if is_in_decorator => {}
            AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                return !is_called_at_once(nodes, node.id());
            }
            // The field of an object, not of the class itself.
            AstKind::PropertyDefinition(field) => {
                let value = field.value.as_ref().map(GetSpan::span);
                return !field.r#static
                    && value.is_some_and(|value| value.contains_inclusive(place));
            }
            _ => {}
        }
        false
    })
}

/// `(() => {})()`
fn is_called_at_once(nodes: &AstNodes, function: NodeId) -> bool {
    let span = nodes.kind(function).span();
    let mut around = nodes.ancestor_kinds(function);
    let parent = around.find(|kind| !matches!(kind, AstKind::ParenthesizedExpression(_)));
    matches!(parent, Some(AstKind::CallExpression(call)) if call.callee.span().contains_inclusive(span))
}

fn uses_in<'a>(semantic: &Semantic<'a>, statements: &[Span]) -> Vec<Use<'a>> {
    let (nodes, scoping) = (semantic.nodes(), semantic.scoping());
    let root = scoping.root_scope_id();
    let mut uses = Vec::new();
    for node in nodes.iter() {
        let AstKind::IdentifierReference(name) = node.kind() else { continue };
        let reference = scoping.get_reference(name.reference_id());
        let symbol = reference.symbol_id().or_else(|| {
            // `import type { a }` and then `a()`, which doesn't compile.
            let own = scoping.get_root_binding(name.name)?;
            scoping.symbol_flags(own).contains(SymbolFlags::TypeImport).then_some(own)
        });
        if symbol.is_some_and(|symbol| scoping.symbol_scope_id(symbol) != root) {
            continue;
        }
        let Some(statement) = statement_at(statements, name.span.start) else { continue };
        let is_export = matches!(nodes.parent_kind(node.id()), AstKind::ExportSpecifier(_));
        let flags = reference.flags();
        // The compiler can make a value out of this type.
        let is_metadata = is_metadata(nodes, node.id());
        uses.push(Use {
            name: name.name.as_str(),
            symbol,
            span: name.span,
            statement,
            is_type: !is_export && !flags.is_value() && !is_metadata,
            is_typeof: is_typeof(nodes, node.id()),
            is_write: flags.is_write(),
            is_while_loading: is_metadata || !waits_for_a_call(nodes, node.id(), name.span),
            is_export,
        });
    }
    uses.sort_by_key(|it| it.span.start);
    uses
}
