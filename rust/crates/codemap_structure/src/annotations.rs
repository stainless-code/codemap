//! `@Test` and all others: what they stand at, and which methods are tests.

use codemap_facts::{Decorator, Suite};
use codemap_text::count;
use tree_sitter::Node;

use crate::grammar::Role;
use crate::walk::Walk;

/// Of JUnit and TestNG, and those that a project makes of them: `@ParameterizedTest`.
fn is_test(annotation: &str) -> bool {
    annotation.ends_with("Test") || matches!(annotation, "TestFactory" | "TestTemplate")
}

/// `@DisabledOnOs(WINDOWS)`, but not `@Disabled`.
fn is_condition(annotation: &str) -> bool {
    let rest = annotation.strip_prefix("Disabled").or_else(|| annotation.strip_prefix("Enabled"));
    rest.is_some_and(|rest| !rest.is_empty())
}

impl<'a> Walk<'a> {
    /// Before the type or the method is entered.
    pub(crate) fn add_annotations(&mut self, node: Node, symbol: usize) -> Vec<&'a str> {
        let mut found = Vec::new();
        let mut cursor = node.walk();
        let mut parts: Vec<_> = node.named_children(&mut cursor).collect();
        if let Some(modifiers) = parts.iter().find(|part| part.kind() == "modifiers") {
            let mut cursor = modifiers.walk();
            parts = modifiers.named_children(&mut cursor).collect();
        }
        let target_kind = match self.facts.symbols[symbol].kind {
            "interface" | "record" => "class",
            kind => kind,
        };
        for part in parts.into_iter().filter(|part| self.grammar.role(*part) == Role::Annotation) {
            let Some(name) = part.child_by_field_id(self.grammar.name) else { continue };
            let args = part.child_by_field_id(self.grammar.arguments);
            let written = self.text(name);
            found.push(written.rsplit('.').next().unwrap_or(written));
            self.facts.decorators.push(Decorator {
                symbol,
                target_kind,
                name: written,
                at: self.lines.position(count(name.start_byte())),
                args: args.map(|args| self.text(args)),
            });
        }
        found
    }

    /// The method was just entered.
    pub(crate) fn add_test(&mut self, method: usize, annotations: &[&'a str]) {
        let class = self.around.len().checked_sub(2);
        let is_old = class.is_some_and(|class| self.around[class].is_old_test);
        let is_named = self.facts.symbols[method].name.starts_with("test");
        if !(annotations.iter().any(|one| is_test(one)) || is_old && is_named) {
            return;
        }
        let parent = class.and_then(|class| self.suite_of(class));
        self.add_suite(method, parent, annotations);
    }

    /// Of a type with a test, and of those around it.
    fn suite_of(&mut self, around: usize) -> Option<usize> {
        if let Some(known) = self.around[around].suite {
            return Some(known);
        }
        let symbol = self.around[around].symbol?;
        let parent = around.checked_sub(1).and_then(|outer| self.suite_of(outer));
        let annotations = std::mem::take(&mut self.around[around].annotations);
        let suite = self.add_suite(symbol, parent, &annotations);
        self.around[around].suite = Some(suite);
        Some(suite)
    }

    fn add_suite(&mut self, symbol: usize, parent: Option<usize>, annotations: &[&str]) -> usize {
        let from_testng = self.facts.imports.iter().any(|one| one.source.starts_with("org.testng"));
        let symbol = &self.facts.symbols[symbol];
        self.facts.suites.push(Suite {
            name: symbol.name,
            line_start: symbol.line_start,
            line_end: symbol.line_end,
            parent,
            is_class: symbol.kind != "method",
            is_skipped: annotations.iter().any(|one| matches!(*one, "Disabled" | "Ignore")),
            is_conditional: annotations.iter().any(|one| is_condition(one)),
            framework: if from_testng { "testng" } else { "junit" },
        });
        self.facts.suites.len() - 1
    }
}
