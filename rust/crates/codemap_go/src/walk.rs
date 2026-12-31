//! Goes through a file once and writes down what it finds.

use codemap_facts::{Facts, ParseError, RuntimeMarker, Scope};
use codemap_text::{Lines, Position, count};
use gosyn::ast::{
    BlockStmt, DeclStmt, Declaration, Element, Expression, FieldList, File, ForStmt, FuncLit,
    IfStmt, LiteralValue, Operation, RangeStmt, Statement, TypeSwitchStmt,
};
use gosyn::token::{Operator, TokenKind};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::comments::Comments;
use crate::complexity::{Complexity, changes_in, is_logic, logic_of};
use crate::imports::Packages;
use crate::names::Package;
use crate::parse::Places;
use crate::values::{Way, element_behind, key_behind};

/// The file, a function, or a function in another one that has a name.
pub(crate) struct Around {
    /// `Command.Find`. Nothing for the file.
    pub(crate) name: String,
    pub(crate) scope: u32,
    pub(crate) symbol: Option<usize>,
    pub(crate) complexity: Complexity,
    /// The test that this is, and the parts of it that are open.
    pub(crate) suites: Vec<usize>,
}

#[derive(Clone, Copy)]
pub(crate) struct OpenFunction<'a> {
    pub(crate) name: &'a str,
    /// `c` of `func (c *Command) Find()`
    pub(crate) receiver: Option<&'a str>,
    pub(crate) is_method: bool,
    pub(crate) calls_itself: bool,
}

/// What a name in a function means.
#[derive(Clone)]
pub(crate) enum Local {
    /// With the way to what it holds, if somebody knows it.
    Variable(Way),
    /// It has a symbol. The way is its type.
    Function(Way),
    /// With what it is made of. Nothing for a while, until that is known.
    Type(Way),
}

#[expect(clippy::struct_excessive_bools, reason = "each is a state of its own")]
pub(crate) struct Walk<'a> {
    pub(crate) source: &'a str,
    pub(crate) lines: &'a Lines,
    pub(crate) places: &'a Places,
    pub(crate) comments: &'a Comments<'a>,
    pub(crate) facts: Facts<'a>,
    /// The innermost last. The file is always there.
    pub(crate) around: Vec<Around>,
    /// The function of the file that is open.
    pub(crate) open: Option<OpenFunction<'a>>,
    /// The names of all functions and blocks that are open, the innermost last.
    pub(crate) locals: Vec<(&'a str, Local)>,
    /// The packages by the names that they have in this file.
    pub(crate) packages: FxHashMap<&'a str, Package<'a>>,
    /// The names of packages that the file uses, with the place of the import and how
    /// it writes them.
    pub(crate) taken: Vec<(usize, &'a str, &'a str)>,
    pub(crate) used: FxHashSet<(usize, &'a str)>,
    /// Names of the own package that the file uses.
    pub(crate) own_names: FxHashSet<&'a str>,
    /// The places of `import . "x"` among the imports.
    pub(crate) dot_imports: Vec<usize>,
    pub(crate) project: &'a dyn Packages,
    /// Where only a type can stand.
    pub(crate) is_type: bool,
    /// Left of a `=`
    pub(crate) is_write: bool,
    /// Something of the next expression is taken or called.
    pub(crate) goes_on: bool,
    /// Go runs tests only in these.
    pub(crate) is_test_file: bool,
}

impl<'a> Walk<'a> {
    pub(crate) fn new(
        source: &'a str,
        path: &str,
        lines: &'a Lines,
        places: &'a Places,
        comments: &'a Comments<'a>,
        project: &'a dyn Packages,
    ) -> Self {
        let mut walk = Self {
            source,
            lines,
            places,
            comments,
            facts: Facts::default(),
            around: Vec::new(),
            open: None,
            locals: Vec::new(),
            packages: FxHashMap::default(),
            taken: Vec::new(),
            used: FxHashSet::default(),
            own_names: FxHashSet::default(),
            dot_imports: Vec::new(),
            project,
            is_type: false,
            is_write: false,
            goes_on: false,
            is_test_file: path.ends_with("_test.go"),
        };
        walk.push("module", None, None, (1, lines.count()));
        walk
    }

    pub(crate) fn file(mut self, file: &File) -> Facts<'a> {
        self.facts.scopes[0].owner = Some(self.token(file.pkg_name.pos));
        for import in &file.imports {
            self.import(import);
        }
        for declaration in &file.decl {
            self.begins(match declaration {
                Declaration::Function(function) => function.typ.pos,
                Declaration::Type(types) => types.pos0,
                Declaration::Const(constants) => constants.pos0,
                Declaration::Variable(variables) => variables.pos0,
            });
            match declaration {
                Declaration::Function(function) => self.function(function, &file.pkg_name.name),
                Declaration::Type(types) => self.types(types),
                Declaration::Const(constants) => self.constants(constants),
                Declaration::Variable(variables) => self.variables(variables),
            }
        }
        self.add_names_of_dot_imports(&file.pkg_name.name);
        self.add_imported_names();
        self.split_imports();
        self.add_dependencies(&file.pkg_name.name);
        self.add_exports();
        self.add_embedded_files();
        self.facts
    }

    pub(crate) fn push(
        &mut self,
        kind: &'static str,
        owner: Option<&'a str>,
        symbol: Option<usize>,
        (line_start, line_end): (u32, u32),
    ) {
        let scope = count(self.facts.scopes.len());
        let parent = self.around.last();
        let name = match (parent, owner) {
            (Some(parent), Some(owner)) if !parent.name.is_empty() => {
                format!("{}.{owner}", parent.name)
            }
            (_, owner) => owner.unwrap_or_default().to_owned(),
        };
        self.facts.scopes.push(Scope {
            kind,
            parent: parent.map(|outer| outer.scope),
            line_start,
            line_end,
            owner,
        });
        let complexity = Complexity::default();
        self.around.push(Around { name, scope, symbol, complexity, suites: Vec::new() });
    }

    pub(crate) fn here(&mut self) -> &mut Around {
        self.around.last_mut().expect("the file is always there")
    }

    /// Outside of all functions.
    pub(crate) const fn is_top(&self) -> bool {
        self.around.len() == 1
    }

    pub(crate) fn innermost(&self) -> &Around {
        self.around.last().expect("the file is always there")
    }

    /// The source from one place of the parser to another.
    pub(crate) fn text(&self, start: usize, end: usize) -> &'a str {
        &self.source[self.places.byte(start) as usize..self.places.byte(end) as usize]
    }

    /// The name or the literal that starts at a place.
    pub(crate) fn token(&self, start: usize) -> &'a str {
        self.text(start, self.places.end_of_token(start))
    }

    pub(crate) fn text_of(&self, expression: &Expression) -> &'a str {
        self.text(expression.pos(), self.places.end(expression))
    }

    pub(crate) fn line(&self, at: usize) -> u32 {
        self.lines.line(self.places.byte(at))
    }

    pub(crate) fn columns(&self, start: usize, end: usize) -> (Position, u32) {
        self.lines.columns(self.places.byte(start), self.places.byte(end))
    }

    pub(crate) fn mark(
        &mut self,
        kind: &'static str,
        (start, end): (usize, usize),
        detail: Option<&'a str>,
    ) {
        let (at, end) = self.columns(start, end);
        let scope = self.innermost().scope;
        let detail = detail.map(Into::into);
        self.facts.runtime_markers.push(RuntimeMarker { kind, at, end, detail, scope });
    }

    /// Nothing for a name that isn't one of the function.
    pub(crate) fn local(&self, name: &str) -> Option<&Local> {
        self.locals.iter().rev().find(|(local, _)| *local == name).map(|(_, local)| local)
    }

    pub(crate) fn bind(&mut self, name: usize, local: Local) {
        let name = self.token(name);
        if name != "_" {
            self.locals.push((name, local));
        }
    }

    /// The names that `read` binds end with it.
    pub(crate) fn block(&mut self, read: impl FnOnce(&mut Self)) {
        let before = self.locals.len();
        read(self);
        self.locals.truncate(before);
    }

    /// A function in another one belongs to the numbers of both.
    fn count(&mut self, add: impl Fn(&mut Complexity)) {
        self.around.iter_mut().for_each(|around| add(&mut around.complexity));
    }

    fn nested(&mut self, read: impl FnOnce(&mut Self)) {
        self.count(Complexity::enter);
        self.block(read);
        self.count(Complexity::leave);
    }

    fn branch(&mut self) {
        self.count(|complexity| {
            complexity.branches += 1;
            complexity.structure();
        });
    }

    fn body(&mut self, body: &BlockStmt) {
        self.nested(|walk| walk.statements(&body.list));
    }

    pub(crate) fn statements(&mut self, statements: &[Statement]) {
        for statement in statements {
            if !matches!(statement, Statement::Empty(_)) {
                self.begins(start_of(statement));
            }
            self.statement(statement);
        }
    }

    /// The parser takes `foo bar := 1` as two statements. For Go it is a mistake:
    /// only a line break or a `;` ends one.
    pub(crate) fn begins(&mut self, start: usize) {
        self.begins_after(start, "the end of the statement", |before, is_new_line| {
            use Operator::{BraceLeft, Colon, ParenLeft, SemiColon};
            let is_sign =
                matches!(before, TokenKind::Operator(SemiColon | BraceLeft | ParenLeft | Colon));
            is_sign || is_new_line
        });
    }

    /// The same for `{a b}` and `(a int b int)`, which have no comma.
    pub(crate) fn begins_element(&mut self, start: usize) {
        self.begins_after(start, "`,`", |before, _| {
            use Operator::{BraceLeft, Comma, ParenLeft};
            matches!(before, TokenKind::Operator(Comma | BraceLeft | ParenLeft))
        });
    }

    /// And for `switch a b {`.
    fn begins_tag(&mut self, start: usize) {
        self.begins_after(start, "`{`", |before, _| {
            use TokenKind::{Keyword, Operator};
            use gosyn::token::{Keyword as Word, Operator as Sign};
            matches!(before, Keyword(Word::Switch) | Operator(Sign::SemiColon))
        });
    }

    fn begins_after(
        &mut self,
        start: usize,
        expected: &str,
        is_right: impl Fn(TokenKind, bool) -> bool,
    ) {
        let Some(before) = self.places.before(start) else { return };
        let is_new_line = self.line(before.end - 1) != self.line(start);
        if !is_right(before.kind, is_new_line) && self.facts.errors.len() < crate::MOST_ERRORS {
            let at = self.lines.position(self.places.byte(start));
            let message = format!("expected {expected}, found `{}`", self.token(start));
            self.facts.errors.push(ParseError {
                line: at.line,
                column: at.column,
                message,
                line_end: None,
            });
        }
    }

    fn maybe(&mut self, statement: Option<&Statement>) {
        if let Some(statement) = statement {
            self.statement(statement);
        }
    }

    fn statement(&mut self, statement: &Statement) {
        match statement {
            Statement::Go(one) => self.call(&one.call),
            Statement::Defer(one) => self.call(&one.call),
            Statement::Expr(one) => self.expression(&one.expr),
            Statement::IncDec(one) => self.expression(&one.expr),
            Statement::Send(one) => {
                self.expression(&one.chan);
                self.expression(&one.value);
            }
            Statement::Return(one) => self.expressions(&one.ret),
            Statement::Block(block) => self.block(|walk| walk.statements(&block.list)),
            Statement::Label(one) => self.statement(&one.stmt),
            Statement::Branch(one) if one.ident.is_some() => {
                self.count(|complexity| complexity.cognitive += 1);
            }
            Statement::Branch(_) | Statement::Empty(_) => {}
            Statement::Assign(assign) => self.assign(assign),
            Statement::Declaration(declaration) => self.local_declaration(declaration),
            Statement::If(one) => {
                self.branch();
                self.if_statement(one);
            }
            Statement::For(one) => self.for_loop(one),
            Statement::Range(one) => self.range_loop(one),
            Statement::Switch(one) => self.block(|walk| {
                walk.maybe(one.init.as_deref());
                walk.count(Complexity::structure);
                if let Some(tag) = &one.tag {
                    walk.begins_tag(tag.pos());
                    walk.expression(tag);
                }
                for case in &one.block.body {
                    walk.case(&case.list, &case.body);
                }
            }),
            Statement::TypeSwitch(one) => self.type_switch(one),
            Statement::Select(one) => {
                self.count(Complexity::structure);
                for case in &one.body.body {
                    self.count(|complexity| complexity.branches += u32::from(case.comm.is_some()));
                    self.nested(|walk| {
                        walk.maybe(case.comm.as_deref());
                        walk.statements(&case.body);
                    });
                }
            }
        }
    }

    /// Its `else if` is as deep as the `if`, so it counts only once.
    fn if_statement(&mut self, one: &IfStmt) {
        self.block(|walk| {
            walk.maybe(one.init.as_deref());
            walk.expression(&one.cond);
            walk.body(&one.body);
            match one.else_.as_deref() {
                Some(Statement::If(next)) => {
                    walk.count(|complexity| {
                        complexity.branches += 1;
                        complexity.cognitive += 1;
                    });
                    walk.if_statement(next);
                }
                Some(Statement::Block(block)) => {
                    walk.count(|complexity| complexity.cognitive += 1);
                    walk.body(block);
                }
                _ => {}
            }
        });
    }

    fn for_loop(&mut self, one: &ForStmt) {
        self.block(|walk| {
            walk.maybe(one.init.as_deref());
            walk.branch();
            walk.maybe(one.cond.as_deref());
            walk.maybe(one.post.as_deref());
            walk.body(&one.body);
        });
    }

    fn range_loop(&mut self, one: &RangeStmt) {
        self.branch();
        self.expression(&one.expr);
        self.block(|walk| {
            let is_new = one.op.as_ref().is_some_and(|(_, op)| *op == Operator::Define);
            let all = walk.way_to(&one.expr);
            let key = one.key.iter().map(|key| (key, key_behind as fn(String) -> String));
            let value = one.value.iter().map(|value| (value, element_behind as _));
            for (target, part) in key.chain(value) {
                let way = all.as_ref().map(|all| part(all.as_ref().to_owned()).into());
                walk.assign_to(target, is_new, way);
            }
            walk.body(&one.body);
        });
    }

    /// `switch v := value.(type)`: in a case with one type, `v` has that type.
    fn type_switch(&mut self, one: &TypeSwitchStmt) {
        self.block(|walk| {
            walk.maybe(one.init.as_deref());
            walk.count(Complexity::structure);
            let mut bound = None;
            match one.tag.as_deref() {
                Some(tag @ Statement::Assign(assign)) => {
                    walk.begins_tag(start_of(tag));
                    walk.expressions(&assign.right);
                    if let [Expression::Ident(name)] = &*assign.left {
                        let whole = assign.right.first().and_then(|value| match value {
                            Expression::TypeAssert(assertion) => walk.way_to(&assertion.left),
                            _ => None,
                        });
                        bound = Some((name.pos, whole));
                    }
                }
                Some(tag) => {
                    walk.begins_tag(start_of(tag));
                    walk.statement(tag);
                }
                None => {}
            }
            for case in &one.block.body {
                walk.count(|all| all.branches += u32::from(!case.list.is_empty()));
                case.list.iter().for_each(|typ| walk.typ(typ));
                walk.nested(|walk| {
                    if let Some((name, whole)) = &bound {
                        let way = match &*case.list {
                            [only] => walk.way_to_type(only),
                            _ => whole.clone(),
                        };
                        walk.bind(*name, Local::Variable(way));
                    }
                    walk.statements(&case.body);
                });
            }
        });
    }

    /// `default` has no values, and is the way that is left.
    fn case(&mut self, values: &[Expression], body: &[Statement]) {
        self.count(|complexity| complexity.branches += u32::from(!values.is_empty()));
        self.expressions(values);
        self.nested(|walk| walk.statements(body));
    }

    pub(crate) fn assign_to(&mut self, target: &Expression, is_new: bool, way: Way) {
        match target {
            Expression::Ident(name) if is_new => self.bind(name.pos, Local::Variable(way)),
            target => self.write_to(target),
        }
    }

    /// `name = …`. In `list[at].name = …`, only `name` is written to.
    pub(crate) fn write_to(&mut self, target: &Expression) {
        match target {
            Expression::Ident(_) => {
                self.is_write = true;
                self.expression(target);
                self.is_write = false;
            }
            Expression::Selector(selector) => {
                let first = self.facts.references.len();
                self.goes_on = true;
                self.expression(target);
                // Behind all that stands in front of it.
                if let Some(last) = self.facts.references[first..].last_mut() {
                    last.is_write = !last.is_qualifier && last.name == selector.sel.name;
                }
            }
            target => self.expression(target),
        }
    }

    /// Something that can only be a type.
    pub(crate) fn typ(&mut self, typ: &Expression) {
        let before = std::mem::replace(&mut self.is_type, true);
        self.expression(typ);
        self.is_type = before;
    }

    fn value(&mut self, value: &Expression) {
        let before = std::mem::replace(&mut self.is_type, false);
        self.expression(value);
        self.is_type = before;
    }

    pub(crate) fn expressions<'e>(&mut self, all: impl IntoIterator<Item = &'e Expression>) {
        for expression in all {
            self.expression(expression);
        }
    }

    /// Types are expressions too.
    pub(crate) fn expression(&mut self, expression: &Expression) {
        let goes_on = std::mem::take(&mut self.goes_on);
        match expression {
            Expression::Ident(name) => self.name(name),
            Expression::BasicLit(_) => {}
            Expression::Call(call) => self.call(call),
            Expression::FuncLit(function) => self.unnamed_literal(function),
            Expression::Operation(operation) => self.operation(operation, false),
            Expression::Selector(selector) => self.selector(selector, goes_on),
            Expression::Index(index) => {
                self.expression(&index.left);
                self.expression(&index.index);
            }
            Expression::IndexList(list) => {
                self.expression(&list.left);
                self.expressions(&list.indices);
            }
            Expression::Slice(slice) => {
                self.expression(&slice.left);
                self.expressions(slice.index.iter().filter_map(Option::as_deref));
            }
            Expression::TypeAssert(assertion) => {
                self.expression(&assertion.left);
                assertion.right.iter().for_each(|right| self.typ(right));
            }
            Expression::CompositeLit(literal) => {
                self.typ(&literal.typ);
                let has_values = matches!(
                    &*literal.typ,
                    Expression::TypeMap(_) | Expression::TypeArray(_) | Expression::TypeSlice(_)
                );
                self.values(&literal.val, has_values);
            }
            Expression::Ellipsis(dots) => self.expressions(dots.elt.as_deref()),
            Expression::Range(range) => self.expression(&range.right),
            Expression::Star(star) => self.expression(&star.right),
            Expression::Paren(inner) => {
                self.goes_on = goes_on;
                self.expression(&inner.expr);
            }
            Expression::List(list) => self.expressions(list),
            Expression::TypeMap(map) => {
                self.typ(&map.key);
                self.typ(&map.val);
            }
            Expression::TypeArray(array) => {
                self.value(&array.len);
                self.typ(&array.typ);
            }
            Expression::TypeSlice(slice) => self.typ(&slice.typ),
            Expression::TypeChannel(channel) => self.typ(&channel.typ),
            Expression::TypePointer(pointer) => self.typ(&pointer.typ),
            Expression::TypeFunction(function) => {
                self.types_of(&function.params);
                self.types_of(&function.result);
            }
            Expression::TypeStruct(one) => {
                for field in &one.fields {
                    self.begins(
                        field.name.first().map_or_else(|| field.typ.pos(), |name| name.pos),
                    );
                    self.typ(&field.typ);
                }
            }
            Expression::TypeInterface(one) => self.types_of(&one.methods),
        }
    }

    pub(crate) fn types_of(&mut self, fields: &FieldList) {
        fields.list.iter().for_each(|field| self.typ(&field.typ));
    }

    /// `{Name: value, {1, 2}}`. In a map or a list, `Name` is a value too.
    fn values(&mut self, literal: &LiteralValue, has_values: bool) {
        for element in &literal.values {
            self.begins_element(start_of_element(element.key.as_ref().unwrap_or(&element.val)));
            match &element.key {
                Some(Element::Expr(Expression::Ident(name))) if !has_values => {
                    self.refer(name.pos, "member", false);
                }
                Some(key) => self.element(key),
                None => {}
            }
            self.element(&element.val);
        }
    }

    fn element(&mut self, element: &Element) {
        match element {
            Element::Expr(expression) => self.expression(expression),
            Element::LitValue(literal) => self.values(literal, false),
        }
    }

    /// `is_counted` if it is a part of one whose `&&` and `||` have been counted.
    fn operation(&mut self, operation: &Operation, is_counted: bool) {
        let mut is_counted = is_counted && operation.y.is_some();
        if is_logic(operation) {
            let changes = if is_counted { 0 } else { count(changes_in(&logic_of(operation))) };
            self.count(|complexity| {
                complexity.branches += 1;
                complexity.cognitive += changes;
            });
            is_counted = true;
        }
        for side in [Some(&operation.x), operation.y.as_ref()].into_iter().flatten() {
            self.side_of_operation(side, is_counted);
        }
    }

    fn side_of_operation(&mut self, side: &Expression, is_counted: bool) {
        match side {
            Expression::Operation(inner) => self.operation(inner, is_counted),
            Expression::Paren(inner) => self.side_of_operation(&inner.expr, is_counted),
            side => self.expression(side),
        }
    }

    /// `func(…) { … }` without a name belongs to the function around it. If there is
    /// none, what it declares still isn't a name of the file.
    fn unnamed_literal(&mut self, function: &FuncLit) {
        let is_top = self.is_top();
        if is_top {
            let lines = (self.line(function.typ.pos), self.line(function.body.pos.1));
            self.push("function", None, None, lines);
        }
        self.nested(|walk| walk.literal(function));
        if is_top {
            self.around.pop();
        }
    }

    pub(crate) fn literal(&mut self, function: &FuncLit) {
        self.bind_signature(&function.typ);
        self.statements(&function.body.list);
    }
}

fn start_of(statement: &Statement) -> usize {
    match statement {
        Statement::Go(one) => one.pos,
        Statement::If(one) => one.pos,
        Statement::For(one) => one.pos,
        Statement::Send(one) => one.chan.pos(),
        Statement::Expr(one) => one.expr.pos(),
        Statement::Defer(one) => one.pos,
        Statement::Block(one) => one.pos.0,
        Statement::Range(one) => one.pos.0,
        Statement::Empty(one) => one.pos,
        Statement::Label(one) => one.name.pos,
        Statement::IncDec(one) => one.expr.pos(),
        Statement::Assign(one) => one.left.first().map_or(one.pos, Expression::pos),
        Statement::Return(one) => one.pos,
        Statement::Branch(one) => one.pos,
        Statement::Switch(one) => one.pos,
        Statement::Select(one) => one.pos,
        Statement::TypeSwitch(one) => one.pos,
        Statement::Declaration(DeclStmt::Type(one)) => one.pos0,
        Statement::Declaration(DeclStmt::Const(one)) => one.pos0,
        Statement::Declaration(DeclStmt::Variable(one)) => one.pos0,
    }
}

fn start_of_element(element: &Element) -> usize {
    match element {
        Element::Expr(expression) => expression.pos(),
        Element::LitValue(literal) => literal.pos.0,
    }
}
