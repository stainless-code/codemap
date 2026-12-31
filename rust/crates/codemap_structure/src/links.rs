//! What a file says about others: its package, its imports, the types that it names and
//! what its own types are made of.

use codemap_facts::{Base, Import, ImportKind, ImportedName, Reference, Way};
use codemap_text::count;
use tree_sitter::Node;

use crate::grammar::Role;
use crate::values::{TypeParam, json_or_null, without_args};
use crate::walk::Walk;

impl<'a> Walk<'a> {
    /// `package a.b;` is the name of the scope of the file.
    pub(crate) fn add_package(&mut self, node: Node) {
        let mut cursor = node.walk();
        let name = node.named_children(&mut cursor).filter(|part| self.is_name(*part)).last();
        self.facts.scopes[0].owner = name.map(|name| self.text(name));
    }

    /// `import a.b.C;`, `import a.b.*;` and `import static a.b.C.method;`
    pub(crate) fn add_import(&mut self, node: Node) {
        let mut cursor = node.walk();
        let Some(path) = node.named_children(&mut cursor).find(|part| self.is_name(*part)) else {
            return;
        };
        let written = self.text(path);
        let is_open = path.next_named_sibling().is_some_and(|next| next.kind() == "asterisk");
        let last = path.child_by_field_id(self.grammar.name).unwrap_or(path);
        let name = if is_open { "*" } else { self.text(last) };
        let (line_start, line_end) = self.lines_of(node);
        self.facts.imports.push(Import {
            source: if is_open { format!("{written}.*").into() } else { written.into() },
            names: serde_json::json!([name]).to_string(),
            kind: ImportKind::Import,
            is_type_only: false,
            line_start,
            line_end,
            target: None,
        });
        let place = last.byte_range();
        let (at, end) = self.lines.columns(count(place.start), count(place.end));
        self.facts.names.push(ImportedName {
            import: self.facts.imports.len() - 1,
            name,
            name_at: at,
            name_end: end,
            local: name,
            at,
            end,
            start: count(place.start),
            kind: if is_open { "namespace" } else { "named" },
        });
    }

    /// `Entry` of `Map.Entry` is found through `Map`. A path with its package,
    /// `java.util.Map`, stays whole.
    pub(crate) fn add_type_name(&mut self, node: Node) {
        let mut named = node;
        while self.grammar.role(named) == Role::TypePath {
            let mut cursor = named.walk();
            let Some(first) = named.named_children(&mut cursor).find(|part| {
                matches!(self.grammar.role(*part), Role::TypePath | Role::TypeName)
                    || self.grammar.role(*part) == Role::Nothing && part.named_child_count() > 0
            }) else {
                return;
            };
            named = first;
        }
        let first = self.text(named);
        if !is_type(first) {
            // `var` is no type, and `java.util.List` has its package in front.
            if self.text(node).contains('.') {
                self.refer(self.text(node), node, "type");
            }
        } else if self.grammar.role(named) == Role::TypeName {
            self.refer(first, named, "type");
        }
    }

    /// `Limits` of `Limits.MAX`, `Limits.check()` and `Limits::check`.
    pub(crate) fn add_owner(&mut self, node: Node) {
        let name = self.text(node);
        if is_type(name) {
            self.refer(name, node, "value");
        }
    }

    /// `check` of `Limits::check`: nobody calls it there. A `Limits::new` names the type.
    pub(crate) fn add_method_reference(&mut self, node: Node) {
        let parts = u32::try_from(node.named_child_count()).unwrap_or(0);
        let object = node.child(0);
        let method = parts.checked_sub(1).and_then(|last| node.named_child(last));
        let (Some(object), Some(method)) = (object, method.filter(|_| parts > 1)) else { return };
        if self.grammar.role(method) != Role::Name {
            return;
        }
        let way = match self.grammar.role(object) {
            Role::GenericType | Role::TypeName | Role::TypePath => {
                Some(Way::of_name(&without_args(self.text(object))))
            }
            _ => self.way_to(object),
        };
        self.refer(self.text(method), method, "member");
        if let Some(reference) = self.facts.references.last_mut() {
            reference.receiver = Some(json_or_null(way.as_ref()));
        }
    }

    /// `Test` of `@Test`, and `Outer` of `@Outer.Marked`.
    pub(crate) fn add_annotation(&mut self, name: Node) {
        let mut first = name;
        while let Some(scope) = first.child(0).filter(|_| first.named_child_count() > 1) {
            first = scope;
        }
        let (written, start) = (self.text(name), self.text(first));
        if is_type(start) {
            self.refer(start, first, "type");
        } else if written != start {
            self.refer(written, name, "type");
        }
    }

    pub(crate) fn refer(&mut self, name: &'a str, node: Node, kind: &'static str) {
        if self
            .around
            .iter()
            .any(|around| around.type_params.iter().any(|param| param.name == name))
        {
            return;
        }
        let place = node.byte_range();
        let (at, end) = self.lines.columns(count(place.start), count(place.end));
        self.facts.references.push(Reference {
            name,
            at,
            end,
            kind,
            scope: self.innermost().scope,
            is_write: false,
            is_qualifier: false,
            taken: None,
            receiver: None,
        });
    }

    /// `extends Base<String>`, `implements A, B`
    pub(crate) fn add_bases(&mut self, node: Node, relation: &'static str) {
        let Some(class) = self.innermost().symbol else { return };
        let mut waiting = vec![node];
        while let Some(part) = waiting.pop() {
            match self.grammar.role(part) {
                Role::TypeName | Role::TypePath => self.add_base(class, relation, part, None),
                Role::GenericType => {
                    let args = part.named_child(count(part.named_child_count()) - 1);
                    if let Some(name) = part.named_child(0) {
                        let args = args.map(|args| self.text(args));
                        self.add_base(class, relation, name, args);
                    }
                }
                Role::Annotation => {}
                _ => {
                    let mut cursor = part.walk();
                    let known = waiting.len();
                    waiting.extend(part.named_children(&mut cursor));
                    waiting[known..].reverse();
                }
            }
        }
    }

    fn add_base(
        &mut self,
        class: usize,
        relation: &'static str,
        node: Node,
        args: Option<&'a str>,
    ) {
        let written = self.text(node);
        let name = written.rsplit('.').next().unwrap_or(written);
        self.facts.bases.push(Base {
            class,
            relation,
            name,
            qualified: (name != written).then_some(written),
            type_args: args.map(|args| args.trim_matches(['<', '>'])),
        });
    }

    /// `T` in `class Box<T extends Item>` is no type of the project.
    pub(crate) fn add_type_params(&mut self, node: Node) {
        let mut cursor = node.walk();
        let lists = node.named_children(&mut cursor);
        let Some(list) = lists.into_iter().find(|part| part.kind() == "type_parameters") else {
            return;
        };
        let mut cursor = list.walk();
        for param in list.named_children(&mut cursor) {
            let mut parts = param.walk();
            let is_name = |part: &Node| self.grammar.role(*part) == Role::TypeName;
            let Some(name) = param.named_children(&mut parts).find(is_name) else { continue };
            let name = self.text(name);
            let mut parts = param.walk();
            let bound = param.named_children(&mut parts).find(|part| part.kind() == "type_bound");
            // A `T extends Shape & Named` has the methods of both, so nobody says which one.
            let bound = bound.filter(|bound| bound.named_child_count() == 1);
            let bound = bound.and_then(|bound| self.written_type(bound.named_child(0)?));
            if let Some(around) = self.around.last_mut() {
                around.type_params.push(TypeParam { name, bound });
            }
        }
    }

    fn is_name(&self, node: Node) -> bool {
        self.grammar.role(node) == Role::Name || node.kind() == "scoped_identifier"
    }
}

/// By custom, and nearly everybody keeps to it: packages and variables begin with a small
/// letter.
fn is_type(name: &str) -> bool {
    name.starts_with(char::is_uppercase)
}
