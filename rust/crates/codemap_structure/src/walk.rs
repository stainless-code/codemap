//! Goes through a tree once and writes down what it finds.

use codemap_facts::{Call, Facts, ParseError, Scope};
use codemap_text::{Lines, count, js};
use rustc_hash::FxHashSet;
use tree_sitter::{Node, Tree};

use crate::comments::Comments;
use crate::complexity::Complexity;
use crate::grammar::{Numbered, Role};
use crate::leaves::{Kind, Leaves};

/// Of a part that can't be read.
const SHOWN: usize = 40;
/// Of an object with its parts.
const LONGEST_NAME: usize = 80;

/// The file, a type or a function that has a name.
pub(crate) struct Around<'a> {
    /// `Client.send`. Nothing for the file.
    pub(crate) path: String,
    pub(crate) name: Option<&'a str>,
    pub(crate) scope: u32,
    pub(crate) symbol: Option<usize>,
    /// Of a type.
    pub(crate) kind: Option<&'static str>,
    pub(crate) complexity: Complexity,
}

/// What ends with a node.
#[derive(Clone, Copy)]
struct Open {
    role: Role,
    is_level: bool,
    is_around: bool,
}

pub(crate) struct Found<'a> {
    pub(crate) facts: Facts<'a>,
    pub(crate) comments: Comments<'a>,
    pub(crate) leaves: Leaves,
}

pub(crate) struct Walk<'a> {
    pub(crate) grammar: &'static Numbered,
    pub(crate) source: &'a str,
    pub(crate) lines: &'a Lines,
    pub(crate) comments: Comments<'a>,
    pub(crate) leaves: Leaves,
    pub(crate) facts: Facts<'a>,
    /// The innermost last. The file is always there.
    pub(crate) around: Vec<Around<'a>>,
    open: Vec<Open>,
    error_ends: usize,
    /// The parts of a text aren't words of their own.
    text_ends: usize,
    /// Operations that have been counted with the one around them.
    counted: FxHashSet<usize>,
}

impl<'a> Walk<'a> {
    pub(crate) fn new(grammar: &'static Numbered, source: &'a str, lines: &'a Lines) -> Self {
        let mut walk = Self {
            grammar,
            source,
            lines,
            comments: Comments::new(source),
            leaves: Leaves::default(),
            facts: Facts::default(),
            around: Vec::new(),
            open: Vec::new(),
            error_ends: 0,
            text_ends: 0,
            counted: FxHashSet::default(),
        };
        walk.push("module", None, None, None, (1, lines.count()));
        walk
    }

    pub(crate) fn file(mut self, tree: &Tree) -> Found<'a> {
        let mut cursor = tree.walk();
        'all: loop {
            let field = cursor.field_id().map_or(0, Into::into);
            self.enter(cursor.node(), field);
            if cursor.goto_first_child() {
                continue;
            }
            loop {
                self.leave(cursor.node());
                if cursor.goto_next_sibling() {
                    break;
                }
                if !cursor.goto_parent() {
                    break 'all;
                }
            }
        }
        Found { facts: self.facts, comments: self.comments, leaves: self.leaves }
    }

    fn enter(&mut self, node: Node, field: u16) {
        let role = self.grammar.role(node);
        let outer = self.open.last().map_or(Role::Nothing, |open| open.role);
        let mut open = Open { role, is_level: self.is_level(outer, role, field), is_around: false };
        if node.is_error() || node.is_missing() {
            self.add_error(node);
        }
        if outer == Role::If && field == self.grammar.alternative {
            self.count(|complexity| complexity.cognitive += 1);
        }
        if open.is_level {
            self.count(Complexity::enter);
        }
        match role {
            Role::Type(kind) => open.is_around = self.add_type(node, kind),
            Role::Function(kind) => open.is_around = self.add_function(node, kind),
            Role::Fields(kind) => self.add_fields(node, kind),
            Role::Field(kind) => open.is_around = self.add_field(node, kind),
            Role::Call | Role::Creation => self.add_call(node, role),
            Role::If if outer == Role::If && field == self.grammar.alternative => {
                self.count(|complexity| complexity.branches += 1);
            }
            Role::If | Role::Loop | Role::Catch | Role::Choice => self.count(|complexity| {
                complexity.branches += 1;
                complexity.structure();
            }),
            Role::Switch => self.count(Complexity::structure),
            Role::Case if !self.text(node).starts_with(self.grammar.grammar.default_case) => {
                self.count(|complexity| complexity.branches += 1);
            }
            Role::Jump if node.named_child_count() > 0 => {
                self.count(|complexity| complexity.cognitive += 1);
            }
            Role::Operation => self.add_logic(node),
            Role::Comment => self.comments.add(node.byte_range()),
            _ => {}
        }
        if role != Role::Comment && node.start_byte() >= self.text_ends {
            self.add_leaf(node, role);
        }
        self.open.push(open);
    }

    /// Whether the code in a part of a node is one level deeper than the node.
    fn is_level(&self, outer: Role, role: Role, field: u16) -> bool {
        let Numbered { body, consequence, alternative, .. } = *self.grammar;
        match outer {
            _ if field == 0 => false,
            Role::If => field == consequence || (field == alternative && role != Role::If),
            Role::Choice => field == consequence || field == alternative,
            Role::Loop | Role::Switch | Role::Catch | Role::Lambda => field == body,
            _ => false,
        }
    }

    fn add_leaf(&mut self, node: Node, role: Role) {
        let kind = match role {
            Role::Text => {
                self.text_ends = node.end_byte();
                Kind::Text
            }
            _ if node.child_count() > 0 => return,
            Role::Name => Kind::Name,
            Role::Number => Kind::Number,
            _ => Kind::Sign,
        };
        self.leaves.add(kind, node.byte_range());
    }

    fn leave(&mut self, node: Node) {
        let open = self.open.pop().expect("one for each that was entered");
        if open.is_around {
            self.leave_around(node);
        }
        if open.is_level {
            self.count(Complexity::leave);
        }
    }

    pub(crate) fn push(
        &mut self,
        scope: &'static str,
        kind: Option<&'static str>,
        name: Option<&'a str>,
        symbol: Option<usize>,
        (line_start, line_end): (u32, u32),
    ) {
        let id = count(self.facts.scopes.len());
        let parent = self.around.last();
        let path = match (parent, name) {
            (Some(parent), Some(name)) if !parent.path.is_empty() => {
                format!("{}.{name}", parent.path)
            }
            (_, name) => name.unwrap_or_default().to_owned(),
        };
        self.facts.scopes.push(Scope {
            kind: scope,
            parent: parent.map(|outer| outer.scope),
            line_start,
            line_end,
            owner: name,
        });
        let complexity = Complexity::default();
        self.around.push(Around { path, name, scope: id, symbol, kind, complexity });
    }

    pub(crate) fn innermost(&self) -> &Around<'a> {
        self.around.last().expect("the file is always there")
    }

    pub(crate) fn text(&self, node: Node) -> &'a str {
        &self.source[node.byte_range()]
    }

    /// A function in another one belongs to the numbers of both.
    pub(crate) fn count(&mut self, add: impl Fn(&mut Complexity)) {
        self.around.iter_mut().for_each(|around| add(&mut around.complexity));
    }

    fn add_error(&mut self, node: Node) {
        // One in another is a part of it.
        if node.end_byte() <= self.error_ends && !self.facts.errors.is_empty() {
            return;
        }
        self.error_ends = node.end_byte();
        let at = self.lines.position(count(node.start_byte()));
        let message = if node.is_missing() {
            format!("expected `{}`", node.kind())
        } else {
            let line = js::trim(self.text(node).split('\n').next().unwrap_or_default());
            let shown: String = line.chars().take(SHOWN).collect();
            format!("unexpected `{shown}`")
        };
        let line_end = Some(self.lines_of(node).1);
        self.facts.errors.push(ParseError { line: at.line, column: at.column, message, line_end });
    }

    /// `a && b && c` is as easy to read as `a && b`, `a && b || c` isn't.
    fn add_logic(&mut self, node: Node) {
        if self.logic_of(node).is_none() {
            return;
        }
        self.count(|complexity| complexity.branches += 1);
        if self.counted.remove(&node.id()) {
            return;
        }
        let operators = self.operators(node);
        let changes = 1 + operators.windows(2).filter(|pair| pair[0] != pair[1]).count();
        self.count(|complexity| complexity.cognitive += count(changes));
    }

    fn logic_of(&self, node: Node) -> Option<u16> {
        let operator = node.child_by_field_id(self.grammar.operator)?;
        self.grammar.grammar.logic.contains(&operator.kind()).then(|| operator.kind_id())
    }

    /// Those of `a && (b || c)`, in their order. In `a && !(b || c)`, a new one begins.
    fn operators(&mut self, node: Node) -> Vec<u16> {
        enum Next<'t> {
            Side(Node<'t>),
            Operator(u16),
        }
        let mut found = Vec::new();
        let mut waiting = vec![Next::Side(node)];
        while let Some(next) = waiting.pop() {
            match next {
                Next::Operator(operator) => found.push(operator),
                Next::Side(side) if side.kind() == "parenthesized_expression" => {
                    waiting.extend(side.named_child(0).map(Next::Side));
                }
                Next::Side(side) if self.grammar.role(side) == Role::Operation => {
                    let Some(operator) = self.logic_of(side) else { continue };
                    if side != node {
                        self.counted.insert(side.id());
                    }
                    let side_of = |field| side.child_by_field_id(field).map(Next::Side);
                    waiting.extend(side_of(self.grammar.right));
                    waiting.push(Next::Operator(operator));
                    waiting.extend(side_of(self.grammar.left));
                }
                Next::Side(_) => {}
            }
        }
        found
    }

    fn add_call(&mut self, node: Node, role: Role) {
        let grammar = self.grammar;
        let called = if role == Role::Creation { grammar.typ } else { grammar.name };
        let Some(called) = node.child_by_field_id(called) else { return };
        let Some(name) = self.last_name(called) else { return };
        let object = node.child_by_field_id(grammar.object).filter(|_| role == Role::Call);
        let callee = match object {
            Some(object) => format!("{}.{}", self.object(object), self.text(name)),
            None => self.written_name(called).unwrap_or_else(|| self.text(name)).to_owned(),
        };
        let place = name.byte_range();
        let (at, end) = self.lines.columns(count(place.start), count(place.end));
        let args = node.child_by_field_id(grammar.arguments);
        let around = self.innermost();
        let (caller_name, caller_path) = match around.name {
            Some(name) => (name, around.path.clone()),
            None => ("<module>", "<module>".to_owned()),
        };
        self.facts.calls.push(Call {
            caller: around.symbol,
            caller_name,
            caller_path,
            own_class: None,
            at,
            end,
            args: args.map(|args| {
                args.named_children(&mut args.walk()).filter(|one| !one.is_extra()).count()
            }),
            is_method: object.is_some(),
            scope: Some(around.scope),
            receiver: None,
            callee,
            is_fixture: false,
        });
    }

    /// `Entry` of `Map.Entry<String, Integer>`
    fn last_name<'t>(&self, node: Node<'t>) -> Option<Node<'t>> {
        if self.grammar.role(node) == Role::Name {
            return Some(node);
        }
        let mut cursor = node.walk();
        let names = node.named_children(&mut cursor);
        // The first part of `List<String>`, the last one of `Map.Entry`.
        let parts: Vec<_> = names.filter(|part| !part.kind().ends_with("arguments")).collect();
        self.last_name(*parts.last()?)
    }

    /// Only the last name of a call: a long chain would be read again for each one.
    fn object(&self, object: Node) -> String {
        match self.grammar.role(object) {
            Role::Name => self.text(object).to_owned(),
            Role::Call => object
                .child_by_field_id(self.grammar.name)
                .map_or_else(|| "*".to_owned(), |name| format!("{}()", self.text(name))),
            _ => self.written_name(object).unwrap_or("*").to_owned(),
        }
    }

    /// `this.items` or `Map.Entry`, but nothing for `list[at]`.
    fn written_name(&self, node: Node) -> Option<&'a str> {
        let text = self.text(node);
        let is_name = |c: char| c.is_alphanumeric() || matches!(c, '_' | '$' | '.');
        (node.byte_range().len() <= LONGEST_NAME && text.chars().all(is_name)).then_some(text)
    }
}
