//! Members of a class that only the class itself can use: `#name`, and `private`
//! in TypeScript. All other members can be used on any object that has them, so
//! nobody finds every use.

use codemap_js::Source;
use codemap_js::oxc::ast::ast::{
    AssignmentTargetPropertyIdentifier, AssignmentTargetPropertyProperty, BindingPattern,
    BindingProperty, Class, ClassElement, ComputedMemberExpression, Decorator, Expression,
    FormalParameter, Function, MethodDefinition, PrivateIdentifier, PropertyDefinition,
    PropertyKey, StaticBlock, StaticMemberExpression, TSAccessibility, VariableDeclarator,
};
use codemap_js::oxc::ast_visit::{Visit, walk};
use codemap_js::oxc::span::{GetSpan, Span};
use codemap_js::oxc::syntax::scope::ScopeFlags;
use regex::Regex;
use rusqlite::params;
use serde_json::{Value, json};

use super::Rename;
use crate::Place;
use crate::ask::Ask;
use crate::rows::Row;
use crate::sources::{Sources, contains};

/// What a class says about its member.
#[expect(clippy::struct_excessive_bools, reason = "each one is a word at the member")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Declared {
    class: Span,
    /// `#name`
    is_hash: bool,
    is_static: bool,
    /// `constructor(private name)`
    pub(super) is_parameter: bool,
    /// A decorator can use the name for a column in a database.
    has_decorator: bool,
}

/// The rows for the uses in the class, and places that may mean the member.
#[derive(Default)]
pub(super) struct Uses {
    pub(super) rows: Vec<Row>,
    pub(super) skipped: Vec<Place>,
}

pub(super) struct Member<'a, 's> {
    pub(super) rename: &'a Rename,
    pub(super) ask: &'a Ask<'a>,
    pub(super) sources: &'a Sources<'s>,
    pub(super) file: &'a str,
    pub(super) class_name: Option<&'a str>,
    pub(super) declared: Declared,
}

/// The class around the names at these places, if all of them declare one private
/// member of it.
pub(super) fn declared_at(source: &Source, places: &[(u32, u32)]) -> Option<Declared> {
    let mut found: Option<Declared> = None;
    for (line, column) in places {
        let at = source.lines.offset(source.text, *line, *column)?;
        let mut look = Look { at, class: None, found: None };
        source.walk(|program| look.visit_program(program));
        let declared = look.found?;
        match &mut found {
            // A getter and a setter, or a method with several signatures.
            Some(one) => {
                if one.class != declared.class || one.is_static != declared.is_static {
                    return None;
                }
                one.has_decorator |= declared.has_decorator;
            }
            None => found = Some(declared),
        }
    }
    found
}

struct Look {
    at: u32,
    class: Option<Span>,
    found: Option<Declared>,
}

impl Look {
    fn look_at(
        &mut self,
        key: &PropertyKey,
        accessibility: Option<TSAccessibility>,
        is_static: bool,
        decorators: &[Decorator],
    ) {
        let is_hash = matches!(key, PropertyKey::PrivateIdentifier(_));
        let is_private = is_hash
            || matches!(key, PropertyKey::StaticIdentifier(id) if id.name != "constructor")
                && accessibility == Some(TSAccessibility::Private);
        if is_private
            && contains(key.span(), self.at)
            && let Some(class) = self.class
        {
            self.found = Some(Declared {
                class,
                is_hash,
                is_static,
                is_parameter: false,
                has_decorator: !decorators.is_empty(),
            });
        }
    }
}

impl<'a> Visit<'a> for Look {
    fn visit_class(&mut self, class: &Class<'a>) {
        let around = self.class.replace(class.span);
        walk::walk_class(self, class);
        self.class = around;
    }

    fn visit_method_definition(&mut self, it: &MethodDefinition<'a>) {
        self.look_at(&it.key, it.accessibility, it.r#static, &it.decorators);
        walk::walk_method_definition(self, it);
    }

    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        self.look_at(&it.key, it.accessibility, it.r#static, &it.decorators);
        walk::walk_property_definition(self, it);
    }

    fn visit_formal_parameter(&mut self, it: &FormalParameter<'a>) {
        if it.accessibility == Some(TSAccessibility::Private)
            && it.pattern.span().start == self.at
            && let Some(class) = self.class
        {
            self.found = Some(Declared {
                class,
                is_hash: false,
                is_static: false,
                is_parameter: true,
                has_decorator: false,
            });
        }
        walk::walk_formal_parameter(self, it);
    }
}

impl Member<'_, '_> {
    /// Why it can't get the new name.
    pub(super) fn refusal(&self) -> Option<String> {
        let Rename { old_name, new_name, .. } = self.rename;
        let source = self.sources.tree(self.file)?;
        if self.declared.has_decorator {
            return Some(format!(
                "a decorator of \"{old_name}\" may use the name, so codemap does not rename it."
            ));
        }
        let mut names = Names {
            class: self.declared.class,
            is_hash: self.declared.is_hash,
            name: new_name,
            found: None,
        };
        source.walk(|program| names.visit_program(program));
        if let Some(at) = names.found {
            return Some(self.taken(self.file, source.lines.line(at)));
        }
        if self.declared.is_hash {
            return None;
        }
        // A class above or below it can have a member with the new name.
        let related: Vec<(String, u32)> = self.ask.list(
            "WITH RECURSIVE above(file, name) AS (
               SELECT ?1, ?2
               UNION SELECT base_file_path, base_simple_name FROM above JOIN type_heritage
                 ON child_file_path = file AND child_name = name
               WHERE relation = 'extends' AND base_file_path IS NOT NULL
             ), below(file, name) AS (
               SELECT ?1, ?2
               UNION SELECT child_file_path, child_name FROM below JOIN type_heritage
                 ON base_file_path = file AND base_simple_name = name
             )
             SELECT s.file_path, s.name_line FROM symbols s
             WHERE s.name = ?3 AND s.kind IN ('method', 'property', 'getter', 'setter')
               AND (s.file_path, s.parent_name) IN (SELECT * FROM above UNION SELECT * FROM below)
             ORDER BY s.file_path, s.name_line LIMIT 1",
            params![self.file, self.class_name, new_name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        related.first().map(|(file, line)| self.taken(file, *line))
    }

    fn taken(&self, file: &str, line: u32) -> String {
        format!(
            "\"{}\" is already used at {file}:{line}, so the rename would change what the code means. Choose another name.",
            self.rename.new_name
        )
    }

    pub(super) fn uses(&self) -> Uses {
        let mut uses = Uses::default();
        let Some(source) = self.sources.tree(self.file) else { return uses };
        let Rename { old_name, new_name, .. } = self.rename;
        let mut find = Find {
            declared: self.declared,
            class_name: self.class_name,
            name: old_name,
            new_name,
            this: Vec::new(),
            next_this: None,
            edits: Vec::new(),
            others: Vec::new(),
        };
        source.walk(|program| find.visit_program(program));
        for (at, before, after) in find.edits {
            let place = source.lines.position(at);
            let row = json!({
                "file_path": self.file,
                "line_start": place.line,
                "column_start": place.column,
                "before_pattern": before,
                "after_pattern": after,
                "location_kind": "member",
            });
            if let Value::Object(row) = row {
                uses.rows.push(row);
            }
        }
        if self.declared.is_hash {
            return uses;
        }
        let mut lines: Vec<u32> = find.others.iter().map(|at| source.lines.line(*at)).collect();
        let changed: Vec<u32> = uses
            .rows
            .iter()
            .filter_map(|row| u32::try_from(row["line_start"].as_u64()?).ok())
            .collect();
        lines.extend(
            self.lines_with_name(source.text).into_iter().filter(|line| !changed.contains(line)),
        );
        lines.sort_unstable();
        lines.dedup();
        let to_place = |file: &str, line: u32| Place {
            file_path: file.to_owned(),
            line_start: line.into(),
            reason: None,
        };
        uses.skipped.extend(lines.into_iter().map(|line| to_place(self.file, line)));
        // Tests reach a private member by `service["name"]` or `as any`.
        let importers = self.ask.texts(
            "SELECT DISTINCT from_path FROM dependencies WHERE to_path = ? AND from_path <> to_path
             ORDER BY from_path",
            [self.file],
        );
        for file in importers {
            // Read without a tree, because there can be many.
            let Some(text) = self.sources.text(&file) else { continue };
            let lines = self.lines_with_name(&text);
            uses.skipped.extend(lines.into_iter().map(|line| to_place(&file, line)));
        }
        uses
    }

    /// Lines with `.name` or `"name"`.
    fn lines_with_name(&self, text: &str) -> Vec<u32> {
        let name = regex::escape(&self.rename.old_name);
        let pattern = format!(r#"\.\s*{name}(?:[^\w$]|$)|["'`]{name}["'`]"#);
        let pattern = Regex::new(&pattern).expect("a valid pattern");
        let lines = text.split('\n').zip(1..);
        lines.filter(|(line, _)| pattern.is_match(line)).map(|(_, number)| number).collect()
    }
}

/// Whether the class has the new name already.
struct Names<'n> {
    class: Span,
    is_hash: bool,
    name: &'n str,
    found: Option<u32>,
}

impl<'a> Visit<'a> for Names<'_> {
    fn visit_class(&mut self, class: &Class<'a>) {
        if class.span == self.class && !self.is_hash {
            for element in &class.body.body {
                let key = match element {
                    ClassElement::MethodDefinition(it) => {
                        for parameter in &it.value.params.items {
                            if parameter.has_modifier()
                                && let BindingPattern::BindingIdentifier(id) = &parameter.pattern
                                && id.name == self.name
                            {
                                self.found.get_or_insert(id.span.start);
                            }
                        }
                        &it.key
                    }
                    ClassElement::PropertyDefinition(it) => &it.key,
                    ClassElement::AccessorProperty(it) => &it.key,
                    _ => continue,
                };
                let is_it = !matches!(key, PropertyKey::PrivateIdentifier(_))
                    && key.static_name().is_some_and(|name| name == self.name);
                if is_it {
                    self.found.get_or_insert_with(|| key.span().start);
                }
            }
        }
        walk::walk_class(self, class);
    }

    fn visit_private_identifier(&mut self, it: &PrivateIdentifier<'a>) {
        if self.is_hash && it.name == self.name && contains(self.class, it.span.start) {
            self.found.get_or_insert(it.span.start);
        }
    }
}

/// What `this` is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum This {
    Instance,
    Class,
    Other,
}

struct Find<'n> {
    declared: Declared,
    class_name: Option<&'n str>,
    name: &'n str,
    new_name: &'n str,
    /// Of the functions around, once the walk is in the class.
    this: Vec<This>,
    /// For the function of a method.
    next_this: Option<This>,
    /// Where, what stands there, and what comes there.
    edits: Vec<(u32, String, String)>,
    /// Uses of the name on an object that nobody knows.
    others: Vec<u32>,
}

impl Find<'_> {
    fn edit(&mut self, at: u32) {
        self.edits.push((at, self.name.to_owned(), self.new_name.to_owned()));
    }

    /// Whether the object is certain to have the member.
    fn is_ours(&self, object: &Expression) -> bool {
        let is_static = self.declared.is_static;
        match object {
            Expression::ThisExpression(_) => {
                let wanted = if is_static { This::Class } else { This::Instance };
                self.this.last() == Some(&wanted)
            }
            Expression::Identifier(id) => is_static && Some(id.name.as_str()) == self.class_name,
            _ => false,
        }
    }

    /// Only in the class. Around it, `this` stays empty.
    fn with_this(&mut self, this: This, look: impl FnOnce(&mut Self)) {
        let is_inside = !self.this.is_empty();
        if is_inside {
            self.this.push(this);
        }
        look(self);
        if is_inside {
            self.this.pop();
        }
    }

    /// Of a method or a property that belongs to the class itself.
    fn this_of(&self, is_static: bool) -> Option<This> {
        let is_own = self.this.len() == 1;
        is_own.then_some(if is_static { This::Class } else { This::Instance })
    }

    fn look_at_key(&mut self, key: &PropertyKey, is_static: bool) {
        if let PropertyKey::StaticIdentifier(id) = key
            && !self.declared.is_hash
            && self.this.len() == 1
            && id.name == self.name
            && is_static == self.declared.is_static
        {
            self.edit(id.span.start);
        }
    }

    /// `const { name } = this`
    fn look_at_property(&mut self, property: &BindingProperty, is_ours: bool) {
        let PropertyKey::StaticIdentifier(key) = &property.key else { return };
        if key.name != self.name {
            return;
        }
        if !is_ours {
            self.others.push(key.span.start);
        } else if property.shorthand {
            let after = format!("{}: {}", self.new_name, self.name);
            self.edits.push((key.span.start, self.name.to_owned(), after));
        } else {
            self.edit(key.span.start);
        }
    }
}

impl<'a> Visit<'a> for Find<'_> {
    fn visit_class(&mut self, class: &Class<'a>) {
        if class.span == self.declared.class {
            self.this.push(This::Other);
            walk::walk_class(self, class);
            self.this.pop();
        } else if !self.this.is_empty() {
            let has_own = |element: &ClassElement| {
                let key = match element {
                    ClassElement::MethodDefinition(it) => &it.key,
                    ClassElement::PropertyDefinition(it) => &it.key,
                    ClassElement::AccessorProperty(it) => &it.key,
                    _ => return false,
                };
                matches!(key, PropertyKey::PrivateIdentifier(id) if id.name == self.name)
            };
            if self.declared.is_hash && class.body.body.iter().any(has_own) {
                return;
            }
            // Two, so that nothing in it belongs to the class itself.
            self.with_this(This::Other, |it| {
                it.with_this(This::Other, |it| walk::walk_class(it, class));
            });
        } else {
            walk::walk_class(self, class);
        }
    }

    fn visit_method_definition(&mut self, it: &MethodDefinition<'a>) {
        self.look_at_key(&it.key, it.r#static);
        self.next_this = self.this_of(it.r#static);
        walk::walk_method_definition(self, it);
    }

    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        self.look_at_key(&it.key, it.r#static);
        let this = self.this_of(it.r#static).unwrap_or(This::Other);
        self.with_this(this, |find| walk::walk_property_definition(find, it));
    }

    fn visit_static_block(&mut self, it: &StaticBlock<'a>) {
        let this = self.this_of(true).unwrap_or(This::Other);
        self.with_this(this, |find| walk::walk_static_block(find, it));
    }

    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        let this = self.next_this.take().unwrap_or(This::Other);
        self.with_this(this, |find| walk::walk_function(find, it, flags));
    }

    fn visit_private_identifier(&mut self, it: &PrivateIdentifier<'a>) {
        if self.declared.is_hash && !self.this.is_empty() && it.name == self.name {
            self.edit(it.span.start + 1);
        }
    }

    fn visit_static_member_expression(&mut self, it: &StaticMemberExpression<'a>) {
        if !self.declared.is_hash && it.property.name == self.name {
            if self.is_ours(&it.object) {
                self.edit(it.property.span.start);
            } else {
                self.others.push(it.property.span.start);
            }
        }
        walk::walk_static_member_expression(self, it);
    }

    fn visit_computed_member_expression(&mut self, it: &ComputedMemberExpression<'a>) {
        if !self.declared.is_hash
            && let Expression::StringLiteral(text) = &it.expression
            && text.value == self.name
            && self.is_ours(&it.object)
        {
            self.edit(text.span.start + 1);
        }
        walk::walk_computed_member_expression(self, it);
    }

    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        if !self.declared.is_hash
            && let BindingPattern::ObjectPattern(pattern) = &it.id
        {
            let is_ours = it.init.as_ref().is_some_and(|init| self.is_ours(init));
            for property in &pattern.properties {
                self.look_at_property(property, is_ours);
            }
            if is_ours && let Some(rest) = &pattern.rest {
                self.others.push(rest.span.start);
            }
        }
        walk::walk_variable_declarator(self, it);
    }

    fn visit_assignment_target_property_identifier(
        &mut self,
        it: &AssignmentTargetPropertyIdentifier<'a>,
    ) {
        if !self.declared.is_hash && it.binding.name == self.name {
            self.others.push(it.span.start);
        }
        walk::walk_assignment_target_property_identifier(self, it);
    }

    fn visit_assignment_target_property_property(
        &mut self,
        it: &AssignmentTargetPropertyProperty<'a>,
    ) {
        if !self.declared.is_hash && it.name.is_specific_static_name(self.name) {
            self.others.push(it.span.start);
        }
        walk::walk_assignment_target_property_property(self, it);
    }
}
