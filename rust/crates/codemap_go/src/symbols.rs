//! Functions, types, constants and variables, with the fields and methods of a type.

use std::rc::Rc;

use codemap_facts::{Base, Function, Param, Symbol};
use codemap_text::Position;
use gosyn::ast::{
    AssignStmt, ConstSpec, Decl, DeclStmt, Expression, Field, FuncDecl, FuncLit, FuncType, Ident,
    TypeSpec, VarSpec,
};
use gosyn::token::{LitKind, Operator};

use crate::copied;
use crate::text::{on_one_line, type_on_one_line, unquote};
use crate::values::Way;
use crate::walk::{Local, OpenFunction, Walk};

/// The name of a type that another one is made of.
struct TypeName<'a> {
    /// `Mutex` of `sync.Mutex`
    name: &'a str,
    qualified: Option<&'a str>,
    /// `string` of `Set[string]`
    args: Option<&'a str>,
}

/// Which lines a declaration has: from its first word to its last character.
#[derive(Clone, Copy)]
struct Extent {
    start: usize,
    end: usize,
}

impl<'a> Walk<'a> {
    pub(crate) fn function(&mut self, function: &FuncDecl, package: &str) {
        let receiver = function.recv.as_ref().and_then(|receiver| receiver.list.first());
        let parent = receiver.and_then(|one| self.type_name(&one.typ)).map(|one| one.name);
        let kind = if receiver.is_some() { "method" } else { "function" };
        let end = function
            .body
            .as_ref()
            .map_or_else(|| self.places.end_of_signature(&function.typ), |body| body.pos.1 + 1);
        let extent = Extent { start: function.typ.pos, end };
        let name = self.token(function.name.pos);
        let body = function.body.as_ref().map(|body| body.pos);
        let symbol = self.add_symbol(Symbol {
            signature: self.signature(function.name.pos, &function.typ),
            parent,
            function: Some(self.function_facts(&function.typ, body)),
            ..self.symbol(&function.name, kind, extent)
        });
        self.add_params(name, kind, &function.typ);
        if kind == "function" && name == "main" && package == "main" {
            let end = self.places.end_of_signature(&function.typ);
            self.mark("main", (function.typ.pos, end), None);
        }

        let lines = (self.line(extent.start), self.line(extent.end - 1));
        self.open = Some(OpenFunction {
            name,
            receiver: receiver.and_then(|one| one.name.first()).map(|one| self.token(one.pos)),
            is_method: receiver.is_some(),
            calls_itself: false,
        });
        self.block(|walk| {
            walk.push(kind, Some(name), Some(symbol), lines);
            if let Some(parent) = parent {
                walk.here().name = format!("{parent}.{name}");
            }
            walk.test(function, name, lines);
            if let Some(receiver) = &function.recv {
                walk.types_of(receiver);
                walk.bind_fields(receiver);
            }
            // The types of a generic one: `func (s *Set[K]) Add(key K)`
            for typ in receiver.iter().flat_map(|one| type_params_of(&one.typ)) {
                walk.bind(typ.pos, Local::Variable(None));
            }
            walk.bind_signature(&function.typ);
            if let Some(body) = &function.body {
                walk.statements(&body.list);
            }
            if walk.open.take().is_some_and(|open| open.calls_itself) {
                walk.here().complexity.cognitive += 1;
            }
            walk.leave_function(symbol);
        });
    }

    /// `save := func(…) { … }`: a function with a name, also in another one.
    fn named_literal(&mut self, name: &Ident, function: &FuncLit) {
        let extent = Extent { start: name.pos, end: function.body.pos.1 + 1 };
        let written = self.token(name.pos);
        let is_top = self.is_top();
        let signature = self
            .text(function.typ.pos + "func".len(), { self.places.end_of_signature(&function.typ) });
        let around = self.innermost().symbol;
        let symbol = self.add_symbol(Symbol {
            signature: on_one_line(&format!("{written}{signature}")),
            parent: around.map(|around| self.facts.symbols[around].name),
            return_type: self.results(&function.typ),
            function: Some(self.function_facts(&function.typ, Some(function.body.pos))),
            ..self.symbol(name, "function", extent)
        });
        self.add_params(written, "function", &function.typ);
        let lines = (self.line(extent.start), self.line(extent.end - 1));
        // The one around it counts it as nested.
        if !is_top {
            self.around.iter_mut().for_each(|around| around.complexity.enter());
        }
        self.block(|walk| {
            let suites = walk.innermost().suites.clone();
            walk.push("function", Some(written), Some(symbol), lines);
            walk.here().suites = suites;
            walk.literal(function);
            walk.leave_function(symbol);
        });
        if !is_top {
            self.around.iter_mut().for_each(|around| around.complexity.leave());
        }
    }

    fn leave_function(&mut self, symbol: usize) {
        let around = self.around.pop().expect("one for each that was pushed");
        let facts = self.facts.symbols[symbol].function.as_mut().expect("it is a function");
        facts.complexity = around.complexity.branches + 1;
        facts.cognitive = around.complexity.cognitive;
        facts.nesting = around.complexity.deepest;
    }

    fn function_facts(&self, function: &FuncType, body: Option<(usize, usize)>) -> Function<'a> {
        let has_lines = |(start, end): &(usize, usize)| {
            let code = self.places.between(start + 1, *end);
            // As for JavaScript, one line is no copy.
            code.first()
                .zip(code.last())
                .is_some_and(|(first, last)| self.line(first.start) < self.line(last.end - 1))
        };
        Function {
            params: function.params.list.iter().map(|one| one.name.len().max(1)).sum(),
            return_type: self.results(function),
            body_hash: body
                .filter(has_lines)
                .map(|(start, end)| copied::body_hash(self.places.between(start, end + 1))),
            ..Function::default()
        }
    }

    /// `(*Store, error)`
    fn results(&self, function: &FuncType) -> Option<&'a str> {
        let result = &function.result;
        let start = result.pos.map(|(start, _)| start);
        let start = start.or_else(|| result.list.first().map(|first| first.typ.pos()))?;
        Some(self.text(start, self.places.end_of_fields(result)?))
    }

    pub(crate) fn bind_signature(&mut self, function: &FuncType) {
        for field in &function.params.list {
            self.begins_element(
                field.name.first().map_or_else(|| field.typ.pos(), |name| name.pos),
            );
        }
        for fields in [&function.typ_params, &function.params, &function.result] {
            self.types_of(fields);
            self.bind_fields(fields);
        }
    }

    fn add_params(&mut self, owner: &'a str, kind: &'static str, function: &FuncType) {
        let mut position = 0;
        for field in &function.params.list {
            let is_rest = matches!(field.typ, Expression::Ellipsis(_));
            let annotation = Some(self.text_of(&field.typ));
            for name in &field.name {
                let (at, end) = self.columns(name.pos, self.places.end_of_token(name.pos));
                self.facts.params.push(Param {
                    function: owner,
                    function_kind: kind,
                    position,
                    name: self.token(name.pos),
                    annotation,
                    default: None,
                    is_rest,
                    at,
                    end,
                });
                position += 1;
            }
            // `func(int)`: a value without a name still has its place.
            position += usize::from(field.name.is_empty());
        }
    }

    /// One of `( … )`, which stands on a line of its own.
    fn begins_in<T>(&mut self, group: &Decl<T>, start: usize) {
        if group.pos1.is_some() {
            self.begins(start);
        }
    }

    pub(crate) fn types(&mut self, types: &Decl<TypeSpec>) {
        for one in &types.specs {
            self.begins_in(types, one.name.pos);
            // In a function, a type may name itself.
            if !self.is_top() {
                self.bind(one.name.pos, Local::Type(None));
            }
            self.one_type(one, extent_start(types, one.name.pos));
            if !self.is_top() {
                let is_generic = !one.params.list.is_empty();
                let text = if is_generic { None } else { self.type_text(&one.typ) };
                self.bind(one.name.pos, Local::Type(text.map(Into::into)));
            }
        }
    }

    fn one_type(&mut self, one: &TypeSpec, start: usize) {
        let (kind, word) = match &one.typ {
            Expression::TypeStruct(_) => ("struct", Some("struct")),
            Expression::TypeInterface(_) => ("interface", Some("interface")),
            _ => ("type", None),
        };
        let extent = Extent { start, end: self.places.end(&one.typ) };
        let head = match word {
            Some(word) if !one.alias => {
                let end = one
                    .params
                    .pos
                    .map_or_else(|| self.places.end_of_token(one.name.pos), |(_, end)| end + 1);
                format!("type {} {word}", self.text(one.name.pos, end))
            }
            _ => format!("type {}", self.text(one.name.pos, extent.end)),
        };
        // Of `type Handlers []Handler` and `type Old = New`.
        let is_other = word.is_none() || one.alias;
        let symbol = self.add_symbol(Symbol {
            signature: on_one_line(&head),
            value_type: is_other.then(|| type_on_one_line(self.text_of(&one.typ))),
            ..self.symbol(&one.name, kind, extent)
        });
        let name = self.token(one.name.pos);
        self.block(|walk| {
            walk.types_of(&one.params);
            walk.bind_fields(&one.params);
            match &one.typ {
                Expression::TypeStruct(fields) if !one.alias => {
                    walk.members(name, symbol, &fields.fields);
                }
                Expression::TypeInterface(methods) if !one.alias => {
                    walk.members(name, symbol, &methods.methods.list);
                }
                _ => {}
            }
            walk.typ(&one.typ);
        });
    }

    fn members(&mut self, parent: &'a str, symbol: usize, members: &[Field]) {
        for member in members {
            if member.name.is_empty() {
                if let Some(TypeName { name, qualified, args }) = self.type_name(&member.typ) {
                    let relation = "extends";
                    let base = Base { class: symbol, relation, name, qualified, type_args: args };
                    self.facts.bases.push(base);
                }
                continue;
            }
            let is_method = matches!(&member.typ, Expression::TypeFunction(function)
                if self.token(function.pos) != "func");
            let end_of_type = self.places.end(&member.typ);
            let end =
                member.tag.as_ref().map_or(end_of_type, |tag| self.places.end_of_token(tag.pos));
            for name in &member.name {
                let rest = self.text(member.typ.pos(), end);
                let written = self.token(name.pos);
                let space = if is_method { "" } else { " " };
                let value_type = (!is_method).then(|| type_on_one_line(self.text_of(&member.typ)));
                self.add_symbol(Symbol {
                    signature: on_one_line(&format!("{written}{space}{rest}")),
                    value_type,
                    return_type: match &member.typ {
                        Expression::TypeFunction(function) if is_method => self.results(function),
                        _ => None,
                    },
                    parent: Some(parent),
                    ..self.symbol(
                        name,
                        if is_method { "method" } else { "property" },
                        Extent { start: name.pos, end },
                    )
                });
            }
        }
    }

    /// `*sync.Mutex` and `Set[string]`, but not `~int | string`.
    fn type_name(&self, typ: &Expression) -> Option<TypeName<'a>> {
        match typ {
            Expression::Ident(name) => {
                Some(TypeName { name: self.token(name.pos), qualified: None, args: None })
            }
            Expression::Selector(selector) => Some(TypeName {
                name: self.token(selector.sel.pos),
                qualified: Some(self.text_of(typ)),
                args: None,
            }),
            Expression::Index(index) => {
                let args = Some(self.text(index.pos.0 + 1, index.pos.1));
                Some(TypeName { args, ..self.type_name(&index.left)? })
            }
            Expression::IndexList(list) => {
                let args = Some(self.text(list.pos.0 + 1, list.pos.1));
                Some(TypeName { args, ..self.type_name(&list.left)? })
            }
            Expression::TypePointer(pointer) => self.type_name(&pointer.typ),
            Expression::Star(star) => self.type_name(&star.right),
            Expression::Paren(inner) => self.type_name(&inner.expr),
            Expression::Operation(one) if one.op == Operator::Star && one.y.is_none() => {
                self.type_name(&one.x)
            }
            _ => None,
        }
    }

    pub(crate) fn constants(&mut self, constants: &Decl<ConstSpec>) {
        let mut repeated: Option<Way> = None;
        for one in &constants.specs {
            self.begins_in(constants, one.name.first().map_or(constants.pos0, |name| name.pos));
            // `Second` in `First Level = iota; Second` is a `Level` too.
            if !one.values.is_empty() {
                repeated = match (&one.typ, &*one.values) {
                    (Some(typ), _) => Some(self.way_to_type(typ)),
                    (None, [value]) => Some(self.way_to(value)),
                    _ => None,
                };
            }
            let way = repeated.clone().filter(|_| one.values.is_empty()).flatten();
            self.names("const", &one.name, one.typ.as_ref(), &one.values, way.as_ref(), |name| {
                extent_start(constants, name)
            });
        }
    }

    pub(crate) fn variables(&mut self, variables: &Decl<VarSpec>) {
        for one in &variables.specs {
            self.begins_in(variables, one.name.first().map_or(variables.pos0, |name| name.pos));
            self.names("var", &one.name, one.typ.as_ref(), &one.values, None, |name| {
                extent_start(variables, name)
            });
        }
    }

    /// Those of a function are its own business, apart from a function in them.
    fn names(
        &mut self,
        kind: &'static str,
        names: &[Ident],
        typ: Option<&Expression>,
        values: &[Expression],
        repeated: Option<&Rc<str>>,
        start: impl Fn(usize) -> usize,
    ) {
        if let Some(typ) = typ {
            self.typ(typ);
        }
        let is_top = self.is_top();
        let mut locals = Vec::new();
        for (at, name) in names.iter().enumerate() {
            let value = values.get(at).filter(|_| names.len() == values.len());
            if let Some(Expression::FuncLit(function)) = value
                && name.name != "_"
            {
                self.named_literal(name, function);
                locals.push((name.pos, self.local_function(function)));
                continue;
            }
            let way = typ.map_or_else(
                || match value {
                    Some(value) => self.way_to(value),
                    None => match values.first() {
                        Some(value) => self.way_to_part(value, at),
                        None => repeated.cloned(),
                    },
                },
                |typ| self.way_to_type(typ),
            );
            let written = typ.map(|typ| type_on_one_line(self.text_of(typ)));
            let value_type = written.or_else(|| way.as_deref().map(shown));
            locals.push((name.pos, Local::Variable(way)));
            if is_top && name.name != "_" {
                let end = value.or(typ).map(|last| self.places.end(last));
                let end = end.unwrap_or_else(|| self.places.end_of_token(name.pos));
                let typ = typ.map_or_else(String::new, |typ| format!(" {}", self.text_of(typ)));
                self.add_symbol(Symbol {
                    signature: on_one_line(&format!("{}{typ}", self.token(name.pos))),
                    value: value.and_then(|value| self.plain_value(value)),
                    value_type,
                    ..self.symbol(name, kind, Extent { start: start(name.pos), end })
                });
            }
            self.expressions(value);
        }
        if names.len() != values.len() {
            self.expressions(values);
        }
        if !is_top {
            for (name, local) in locals {
                self.bind(name, local);
            }
        }
    }

    fn local_function(&self, function: &FuncLit) -> Local {
        Local::Function(Some(format!(":{}", self.function_text(&function.typ)).into()))
    }

    pub(crate) fn assign(&mut self, assign: &AssignStmt) {
        if assign.op != Operator::Define {
            self.expressions(&assign.right);
            assign.left.iter().for_each(|target| self.write_to(target));
            return;
        }
        let is_even = assign.left.len() == assign.right.len();
        let mut locals = Vec::new();
        for (at, target) in assign.left.iter().enumerate() {
            let value = assign.right.get(at).filter(|_| is_even);
            let Expression::Ident(name) = target else { continue };
            match value {
                Some(Expression::FuncLit(function)) if name.name != "_" => {
                    self.named_literal(name, function);
                    locals.push((name.pos, self.local_function(function)));
                }
                value => {
                    self.expressions(value);
                    let way = match value {
                        Some(value) => self.way_to(value),
                        None => assign.right.first().and_then(|all| self.way_to_part(all, at)),
                    };
                    locals.push((name.pos, Local::Variable(way)));
                }
            }
        }
        if !is_even {
            self.expressions(&assign.right);
        }
        for (name, local) in locals {
            self.bind(name, local);
        }
    }

    pub(crate) fn local_declaration(&mut self, declaration: &DeclStmt) {
        match declaration {
            DeclStmt::Type(types) => self.types(types),
            DeclStmt::Const(constants) => self.constants(constants),
            DeclStmt::Variable(variables) => self.variables(variables),
        }
    }

    fn plain_value(&self, value: &Expression) -> Option<String> {
        match value {
            Expression::BasicLit(literal) if literal.kind == LitKind::String => {
                Some(unquote(self.token(literal.pos)).into_owned())
            }
            Expression::BasicLit(literal) => Some(self.token(literal.pos).to_owned()),
            Expression::Ident(name) if matches!(&*name.name, "true" | "false" | "nil") => {
                Some(name.name.clone())
            }
            Expression::Operation(one) if one.op == Operator::Sub && one.y.is_none() => {
                matches!(&*one.x, Expression::BasicLit(_)).then(|| self.text_of(value).to_owned())
            }
            _ => None,
        }
    }

    /// `Find(args []string) (*Command, error)`
    fn signature(&self, name: usize, function: &FuncType) -> String {
        on_one_line(self.text(name, self.places.end_of_signature(function)))
    }

    fn symbol(&self, name: &Ident, kind: &'static str, extent: Extent) -> Symbol<'a> {
        let (name_at, name_end): (Position, u32) =
            self.columns(name.pos, self.places.end_of_token(name.pos));
        let (line_start, line_end) = (self.line(extent.start), self.line(extent.end - 1));
        let doc = self.comments.above(line_start);
        let doc = match kind {
            "function" | "method" => doc,
            _ => doc.or_else(|| self.comments.behind(line_end)),
        };
        let name = self.token(name.pos);
        Symbol {
            name,
            kind,
            line_start,
            line_end,
            signature: String::new(),
            doc,
            value: None,
            value_type: None,
            parent: None,
            name_at,
            name_end,
            scope: self.innermost().scope,
            class_scope: None,
            is_public: self.is_top() && name.starts_with(char::is_uppercase),
            return_type: None,
            function: None,
        }
    }

    fn add_symbol(&mut self, symbol: Symbol<'a>) -> usize {
        self.facts.symbols.push(symbol);
        self.facts.symbols.len() - 1
    }
}

/// `*Store` for the way `:*Store`, and `=New()#0` for one that only linking can go.
fn shown(way: &str) -> String {
    way.strip_prefix(':').map_or_else(|| format!("={way}"), str::to_owned)
}

/// `type A struct` starts at `type`, one of a group at its name.
fn extent_start<T>(group: &Decl<T>, name: usize) -> usize {
    if group.pos1.is_some() { name } else { group.pos0 }
}

/// `K` and `V` of `*Map[K, V]`
fn type_params_of(typ: &Expression) -> Vec<&Ident> {
    match typ {
        Expression::TypePointer(pointer) => type_params_of(&pointer.typ),
        Expression::Paren(inner) => type_params_of(&inner.expr),
        Expression::Index(index) => match &*index.index {
            Expression::List(list) => list.iter().filter_map(as_name).collect(),
            one => as_name(one).into_iter().collect(),
        },
        Expression::IndexList(list) => list.indices.iter().filter_map(as_name).collect(),
        _ => Vec::new(),
    }
}

const fn as_name(expression: &Expression) -> Option<&Ident> {
    match expression {
        Expression::Ident(name) => Some(name),
        _ => None,
    }
}
