//! What the walk has to know about a language.

use tree_sitter::{Language, Node};

/// What a node means. One that isn't in the table means nothing by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Role {
    Nothing,
    /// With its `symbols.kind`.
    Type(&'static str),
    Function(&'static str),
    /// Declares a symbol for each [`Role::Declarator`] in it.
    Fields(&'static str),
    /// A symbol that needs no declarator.
    Field(&'static str),
    Declarator,
    Param,
    /// `String... names`
    RestParam,
    Annotation,
    /// A function without a name.
    Lambda,
    /// `client.send(1)`
    Call,
    /// `new Client(1)`
    Creation,
    If,
    Loop,
    Switch,
    /// One way out of a switch.
    Case,
    Catch,
    /// `a ? b : c`
    Choice,
    /// `break outer`, if it names where it goes.
    Jump,
    /// `a && b`, if its operator is one of [`Grammar::logic`].
    Operation,
    Comment,
    Name,
    Text,
    Number,
}

impl Role {
    pub(crate) const fn is_function(self) -> bool {
        matches!(self, Self::Function(_))
    }
}

pub(crate) struct Grammar {
    pub(crate) tree: fn() -> Language,
    pub(crate) roles: &'static [(&'static str, Role)],
    pub(crate) logic: &'static [&'static str],
    /// The start of a comment that says something about what follows.
    pub(crate) doc: &'static str,
    /// Others may use a symbol whose first words are these.
    pub(crate) is_public: fn(Head) -> bool,
    /// `default` is the way that is left, so it isn't counted.
    pub(crate) default_case: &'static str,
}

/// What stands in front of a name.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Head<'a> {
    pub(crate) text: &'a str,
    /// The kind of the type that it is a member of.
    pub(crate) parent_kind: Option<&'static str>,
}

/// A grammar with numbers for its names.
pub(crate) struct Numbered {
    pub(crate) grammar: &'static Grammar,
    pub(crate) tree: Language,
    roles: Vec<Role>,
    pub(crate) name: u16,
    pub(crate) body: u16,
    pub(crate) parameters: u16,
    pub(crate) typ: u16,
    pub(crate) object: u16,
    pub(crate) arguments: u16,
    pub(crate) operator: u16,
    pub(crate) left: u16,
    pub(crate) right: u16,
    pub(crate) consequence: u16,
    pub(crate) alternative: u16,
}

impl Numbered {
    pub(crate) fn new(grammar: &'static Grammar) -> Self {
        let tree = (grammar.tree)();
        let mut roles = vec![Role::Nothing; tree.node_kind_count()];
        for (name, role) in grammar.roles {
            let kind = tree.id_for_node_kind(name, true);
            debug_assert_ne!(kind, 0, "the grammar has no {name}");
            roles[usize::from(kind)] = *role;
        }
        // No field has the number 0.
        let field = |name| tree.field_id_for_name(name).map_or(0, Into::into);
        Self {
            grammar,
            roles,
            name: field("name"),
            body: field("body"),
            parameters: field("parameters"),
            typ: field("type"),
            object: field("object"),
            arguments: field("arguments"),
            operator: field("operator"),
            left: field("left"),
            right: field("right"),
            consequence: field("consequence"),
            alternative: field("alternative"),
            tree,
        }
    }

    pub(crate) fn role(&self, node: Node) -> Role {
        self.roles.get(usize::from(node.kind_id())).copied().unwrap_or(Role::Nothing)
    }
}
