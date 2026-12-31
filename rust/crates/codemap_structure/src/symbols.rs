//! Types and functions, with what a type has.

use codemap_facts::{Function, Param, Symbol, Way};
use codemap_text::count;
use tree_sitter::Node;

use crate::complexity::Complexity;
use crate::grammar::{Head, Role};
use crate::walk::Walk;

impl<'a> Walk<'a> {
    /// Whether what follows is in it.
    pub(crate) fn add_type(&mut self, node: Node, kind: &'static str) -> bool {
        let grammar = self.grammar;
        let Some(name) = node.child_by_field_id(grammar.name) else { return false };
        let head_ends = end_of_head(node, node.child_by_field_id(grammar.body));
        let symbol = self.add_symbol(node, name, kind, head_ends, None);
        let annotations = self.add_annotations(node, symbol);
        let is_old_test = self.extends_test_case(node);
        self.push("class", Some(kind), Some(self.text(name)), Some(symbol), self.lines_of(node));
        if let Some(around) = self.around.last_mut() {
            around.annotations = annotations;
            around.is_old_test = is_old_test;
        }
        let scope = self.innermost().scope;
        self.facts.symbols[symbol].class_scope = Some(scope);
        self.add_type_params(node);
        // `record Point(int x, int y)` has two fields.
        for param in self.params(node) {
            if let Some(name) = self.name_of_param(param) {
                let symbol = self.add_symbol(param, name, "property", param.end_byte(), None);
                self.facts.symbols[symbol].value_type = self.value_type(param);
                self.facts.symbols[symbol].is_public = true;
            }
        }
        true
    }

    pub(crate) fn add_function(&mut self, node: Node, kind: &'static str) -> bool {
        let grammar = self.grammar;
        let Some(name) = node.child_by_field_id(grammar.name) else { return false };
        let body = node.child_by_field_id(grammar.body);
        let params = self.params(node);
        let has_list = node.child_by_field_id(grammar.parameters).is_some();
        let function = body.map(|_| Function {
            params: if has_list { params.len() } else { self.params_of_type(node) },
            return_type: node.child_by_field_id(grammar.typ).map(|typ| self.text(typ)),
            ..Function::default()
        });
        let head_ends = end_of_head(node, body);
        let symbol = self.add_symbol(node, name, kind, head_ends, function);
        let annotations = self.add_annotations(node, symbol);
        self.add_params(self.text(name), kind, &params);
        // For a function around it, it is one level deeper.
        self.count(Complexity::enter);
        self.push("function", None, Some(self.text(name)), Some(symbol), self.lines_of(node));
        self.add_type_params(node);
        self.facts.symbols[symbol].value_type = self.value_type(node);
        self.add_test(symbol, &annotations);
        true
    }

    /// `int a, b;`
    pub(crate) fn add_fields(&mut self, node: Node, kind: &'static str) {
        let mut cursor = node.walk();
        let declarators: Vec<_> = node
            .named_children(&mut cursor)
            .filter(|child| self.grammar.role(*child) == Role::Declarator)
            .collect();
        for declarator in &declarators {
            let Some(name) = declarator.child_by_field_id(self.grammar.name) else { continue };
            let symbol = self.add_symbol(node, name, kind, declarators[0].start_byte(), None);
            self.facts.symbols[symbol].value_type = self.value_type(node);
            self.add_annotations(node, symbol);
            let signature = &mut self.facts.symbols[symbol].signature;
            signature.push(' ');
            signature.push_str(&self.source[name.byte_range()]);
        }
    }

    /// Whether what follows is in it: a value of an enum can have methods.
    pub(crate) fn add_field(&mut self, node: Node, kind: &'static str) -> bool {
        let Some(name) = node.child_by_field_id(self.grammar.name) else { return false };
        let body = node.child_by_field_id(self.grammar.body);
        let head_ends = end_of_head(node, body);
        let symbol = self.add_symbol(node, name, kind, head_ends, None);
        self.facts.symbols[symbol].is_public = true;
        self.facts.symbols[symbol].value_type = self.type_around().and_then(|typ| typ.to_json());
        if body.is_some() {
            self.push("class", None, Some(self.text(name)), Some(symbol), self.lines_of(node));
        }
        body.is_some()
    }

    /// Of JUnit 3, or a class of the project in front of it.
    fn extends_test_case(&self, class: Node) -> bool {
        let mut cursor = class.walk();
        let mut parts = class.named_children(&mut cursor);
        let base = parts.find(|part| self.grammar.role(*part) == Role::Bases("extends"));
        base.is_some_and(|base| self.text(base).ends_with("TestCase"))
    }

    pub(crate) fn type_around(&self) -> Option<Way> {
        let mut around = self.around.iter().rev();
        around.find(|around| around.kind.is_some())?.name.map(Way::of_type)
    }

    /// Of a field, a parameter or a method, as it is declared. Outside of the type, nobody
    /// knows which type stands for a `T`.
    fn value_type(&self, node: Node) -> Option<String> {
        self.type_without_params(node.child_by_field_id(self.grammar.typ)?)?.to_json()
    }

    fn add_symbol(
        &mut self,
        node: Node,
        name: Node,
        kind: &'static str,
        head_ends: usize,
        function: Option<Function<'a>>,
    ) -> usize {
        let grammar = self.grammar.grammar;
        let head_starts = self.head_starts(node);
        let around = self.innermost();
        let head = &self.source[head_starts..name.start_byte().max(head_starts)];
        let head = Head { text: head, parent_kind: around.kind };
        let place = name.byte_range();
        let (name_at, name_end) = self.lines.columns(count(place.start), count(place.end));
        let (line_start, line_end) = self.lines_of(node);
        let signature =
            self.source[head_starts..head_ends.max(head_starts)].trim_end_matches([';', ' ']);
        let parent = around.symbol.is_some().then_some(around);
        self.facts.symbols.push(Symbol {
            name: self.text(name),
            kind,
            line_start,
            line_end,
            signature: signature.split_ascii_whitespace().collect::<Vec<_>>().join(" "),
            doc: self.comments.above(node.start_byte(), grammar.doc),
            value: None,
            parent: parent.and_then(|around| around.name),
            name_at,
            name_end,
            scope: around.scope,
            class_scope: around.kind.map(|_| around.scope),
            is_public: (grammar.is_public)(head),
            return_type: None,
            value_type: None,
            function,
        });
        self.facts.symbols.len() - 1
    }

    /// Behind the annotations at the start.
    fn head_starts(&self, node: Node) -> usize {
        let mut cursor = node.walk();
        cursor.goto_first_child();
        loop {
            let child = cursor.node();
            let role = self.grammar.role(child);
            if matches!(role, Role::Annotation | Role::Comment) {
                let has_next = cursor.goto_next_sibling()
                    || (cursor.goto_parent() && cursor.goto_next_sibling());
                if !has_next {
                    return node.start_byte();
                }
            } else if child.kind() != "modifiers" || !cursor.goto_first_child() {
                return child.start_byte();
            }
        }
    }

    pub(crate) fn lines_of(&self, node: Node) -> (u32, u32) {
        let last = node.end_byte().max(node.start_byte() + 1) - 1;
        (self.lines.line(count(node.start_byte())), self.lines.line(count(last)))
    }

    fn params<'t>(&self, node: Node<'t>) -> Vec<Node<'t>> {
        let Some(list) = node.child_by_field_id(self.grammar.parameters) else { return Vec::new() };
        let is_param =
            |child: &Node| matches!(self.grammar.role(*child), Role::Param | Role::RestParam);
        list.named_children(&mut list.walk()).filter(is_param).collect()
    }

    /// `Pair { check(key); }` in a record has the parameters of the record.
    fn params_of_type(&self, function: Node) -> usize {
        let typ = function.parent().and_then(|body| body.parent());
        typ.map_or(0, |typ| self.params(typ).len())
    }

    fn add_params(&mut self, function: &'a str, function_kind: &'static str, params: &[Node]) {
        for (position, param) in params.iter().enumerate() {
            let is_rest = self.grammar.role(*param) == Role::RestParam;
            let Some(name) = self.name_of_param(*param) else { continue };
            let typ = param
                .child_by_field_id(self.grammar.typ)
                .or_else(|| self.type_without_field(*param));
            let place = name.byte_range();
            let (at, end) = self.lines.columns(count(place.start), count(place.end));
            self.facts.params.push(Param {
                function,
                function_kind,
                position,
                name: self.text(name),
                annotation: typ.map(|typ| self.text(typ)),
                default: None,
                is_rest,
                at,
                end,
            });
        }
    }

    pub(crate) fn name_of_param<'t>(&self, param: Node<'t>) -> Option<Node<'t>> {
        param.child_by_field_id(self.grammar.name).or_else(|| {
            let mut cursor = param.walk();
            let declarator = param
                .named_children(&mut cursor)
                .find(|child| self.grammar.role(*child) == Role::Declarator)?;
            declarator.child_by_field_id(self.grammar.name)
        })
    }

    /// The one of `String... names`, and of `catch (Problem problem)`, for which the
    /// grammar has no field. `A | B` is none.
    pub(crate) fn type_without_field<'t>(&self, param: Node<'t>) -> Option<Node<'t>> {
        let mut cursor = param.walk();
        let typ = param.named_children(&mut cursor).find(|part| {
            let role = self.grammar.role(*part);
            !matches!(role, Role::Declarator | Role::Annotation | Role::Name)
                && part.kind() != "modifiers"
        })?;
        match self.grammar.role(typ) {
            Role::Nothing if typ.named_child_count() == 1 => typ.named_child(0),
            _ => Some(typ),
        }
    }

    pub(crate) fn leave_around(&mut self, node: Node) {
        let around = self.around.pop().expect("one for each that was pushed");
        let Some(symbol) = around.symbol else { return };
        if self.grammar.role(node).is_function() {
            self.count(Complexity::leave);
        }
        let Some(function) = &mut self.facts.symbols[symbol].function else { return };
        function.complexity = around.complexity.branches + 1;
        function.cognitive = around.complexity.cognitive;
        function.nesting = around.complexity.deepest;
        function.body_hash = node
            .child_by_field_id(self.grammar.body)
            .and_then(|body| self.leaves.body_hash(self.source, self.lines, body.byte_range()));
    }
}

fn end_of_head(node: Node, body: Option<Node>) -> usize {
    body.map_or_else(|| node.end_byte(), |body| body.start_byte())
}
