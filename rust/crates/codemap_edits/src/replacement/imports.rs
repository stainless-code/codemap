//! The import statements of one file, and how a new name comes into them.

use std::ops::Range;

use codemap_js::oxc::ast::ast::{ImportDeclaration, ImportDeclarationSpecifier, Statement};
use codemap_js::oxc::span::{GetSpan, Span};
use codemap_js::{Allocator, Source, string};
use codemap_text::js;

use super::edits::Edits;
use crate::sources::is_module_statement;

pub(super) struct Imports {
    pub(super) statements: Vec<Import>,
    /// Where a new one goes if there is none: in front of the first statement.
    start: usize,
    has_module_statement: bool,
}

pub(super) struct Import {
    pub(super) names: Vec<Name>,
    pub(super) module: String,
    place: Range<usize>,
    /// With its quotes.
    module_place: Range<usize>,
    is_type: bool,
}

pub(super) struct Name {
    pub(super) local: String,
    /// As its module calls it. Nothing for a default import and a namespace.
    pub(super) imported: Option<String>,
    place: Range<usize>,
    is_namespace: bool,
    /// `{ type a }`
    is_type: bool,
    /// Line and column of what stands there, for the index.
    tokens: Vec<(u64, u64)>,
}

/// An import of the old name.
pub(super) struct Old {
    pub(super) statement: usize,
    pub(super) at: usize,
    /// Nothing else needs it.
    pub(super) goes: bool,
}

pub(super) struct NewName<'n> {
    pub(super) name: &'n str,
    pub(super) module: &'n str,
    pub(super) is_for_types: bool,
}

const fn range(span: Span) -> Range<usize> {
    span.start as usize..span.end as usize
}

impl Imports {
    pub(super) fn of(arena: &Allocator, source: &Source) -> Self {
        let program = source.program;
        let statements = program.body.iter().filter_map(|statement| match statement {
            Statement::ImportDeclaration(it) => Some(Import::of(arena, source, it)),
            _ => None,
        });
        let first = program.body.first().map(|statement| statement.span().start as usize);
        let behind = program.directives.last().map(|directive| directive.span.end as usize);
        Self {
            statements: statements.collect(),
            start: first.or(behind).unwrap_or(0),
            has_module_statement: program.body.iter().any(is_module_statement),
        }
    }

    pub(super) fn is_common_js(&self, file: &str) -> bool {
        let is_javascript = [".js", ".jsx", ".cjs"].iter().any(|ending| file.ends_with(ending));
        !self.has_module_statement && is_javascript
    }

    pub(super) fn is_type_only(&self, statement: usize, at: usize) -> bool {
        let import = &self.statements[statement];
        import.is_type || import.names[at].is_type
    }

    pub(super) fn lines(&self, old: &Old) -> impl Iterator<Item = u64> + '_ {
        self.statements[old.statement].names[old.at].tokens.iter().map(|(line, _)| *line)
    }

    /// Whether the index means the import itself with this place.
    pub(super) fn holds(&self, statement: usize, at: usize, place: (u64, u64)) -> bool {
        self.statements[statement].names[at].tokens.contains(&place)
    }

    /// What the file calls `name` already, if an import of its module brings it.
    pub(super) fn find(
        &self,
        name: &str,
        is_for_types: bool,
        is_from_module: impl Fn(usize) -> bool,
    ) -> Option<String> {
        for (at, import) in self.statements.iter().enumerate() {
            let fits = |own: &&Name| is_for_types || !import.is_type && !own.is_type;
            let mut names = import.names.iter().filter(fits);
            let own = names.find(|own| own.is_namespace || own.imported.as_deref() == Some(name));
            let Some(own) = own.filter(|_| is_from_module(at)) else { continue };
            return Some(if own.is_namespace {
                format!("{}.{name}", own.local)
            } else {
                own.local.clone()
            });
        }
        None
    }

    /// Writes the import of the new name, and takes away what nobody needs any
    /// more. Gives the line of the import.
    pub(super) fn add(
        &self,
        new: &NewName,
        extended: Option<usize>,
        old: &[Old],
        edits: &mut Edits,
    ) -> u32 {
        let mut going: Vec<&Old> = old.iter().filter(|old| old.goes).collect();
        let line = if let Some(at) = extended {
            // `import { now } from "./time"` becomes `import { clock } from "./time"`.
            let same = going.iter().position(|old| {
                old.statement == at && self.statements[at].names[old.at].imported.is_some()
            });
            if let Some(same) = same {
                let old = going.remove(same);
                let import = &self.statements[at];
                let place = import.names[old.at].place.clone();
                edits.replace(place, import.text_for(new));
            } else {
                self.statements[at].extend(new, edits);
            }
            edits.line(self.statements[at].place.start)
        } else if let Some(same) =
            going.iter().position(|old| self.statements[old.statement].names.len() == 1)
        {
            // The whole statement is about the old name.
            let import = &self.statements[going.remove(same).statement];
            let name = &import.names[0];
            let text = import.text_for(new);
            let text = if name.imported.is_some() { text } else { format!("{{ {text} }}") };
            edits.replace(name.place.clone(), text);
            let quote = import.quote(edits.text());
            edits.replace(import.module_place.clone(), format!("{quote}{}{quote}", new.module));
            edits.line(import.place.start)
        } else {
            self.insert(new, old, edits)
        };
        for old in going {
            self.remove(old, edits);
        }
        line
    }

    /// A statement of its own, behind the import of the old name or the last one.
    fn insert(&self, new: &NewName, old: &[Old], edits: &mut Edits) -> u32 {
        let text = edits.text();
        let before = old.first().map(|old| &self.statements[old.statement]);
        let before = before.or_else(|| self.statements.last());
        let quote = before.map_or('"', |import| import.quote(text));
        let end = before
            .map_or(";", |import| if text[import.place.clone()].ends_with(';') { ";" } else { "" });
        let word = if new.is_for_types { "import type" } else { "import" };
        let line_end = if text.contains("\r\n") { "\r\n" } else { "\n" };
        let statement = format!("{word} {{ {} }} from {quote}{}{quote}{end}", new.name, new.module);
        if let Some(import) = before {
            // Behind everything else on that line.
            let line = &text[import.place.end..];
            let line = &line[..line.find('\n').unwrap_or(line.len())];
            let last = import.place.end + js::trim_end(line).len();
            let c = text[..last].chars().next_back().unwrap_or(';');
            edits.replace(last - c.len_utf8()..last, format!("{c}{line_end}{statement}"));
            return edits.line(last) + 1;
        }
        let start = self.start_with_comment(text);
        let c = text[start..].chars().next().unwrap_or(' ');
        let after = format!("{statement}{line_end}{line_end}{c}");
        edits.replace(start..start + c.len_utf8(), after);
        edits.line(start)
    }

    /// The comment right above the first statement belongs to it.
    fn start_with_comment(&self, text: &str) -> usize {
        let mut start = self.start;
        loop {
            let above = &text[..start];
            let Some(line) = above.strip_suffix('\n') else { return start };
            let from = line.rfind('\n').map_or(0, |end| end + 1);
            let words = js::trim(&line[from..]);
            let is_comment =
                words.starts_with("//") || words.starts_with('*') || words.starts_with("/*");
            let is_for_the_file = ["@ts-", "eslint", "license", "@jest-environment", "@vitest"]
                .iter()
                .any(|word| words.to_ascii_lowercase().contains(word));
            if !is_comment || is_for_the_file {
                return start;
            }
            start = from;
        }
    }

    pub(super) fn remove(&self, old: &Old, edits: &mut Edits) {
        let import = &self.statements[old.statement];
        let text = edits.text();
        if import.names.len() == 1 {
            edits.remove(import.place.clone());
            return;
        }
        let mut place = import.names[old.at].place.clone();
        let spaces = |text: &str| text.len() - text.trim_start_matches([' ', '\t']).len();
        let behind = place.end + spaces(&text[place.end..]);
        if text[behind..].starts_with(',') {
            place.end = behind + 1 + spaces(&text[behind + 1..]);
        } else if let Some(before) = old.at.checked_sub(1) {
            let end = import.names[before].place.end;
            if !text[end..place.start].contains(['\n', '{']) {
                place.start = end;
            }
        }
        edits.remove(place);
    }
}

impl Import {
    fn of(arena: &Allocator, source: &Source, it: &ImportDeclaration) -> Self {
        let position = |span: Span| {
            let at = source.lines.position(span.start);
            (u64::from(at.line), u64::from(at.column))
        };
        let names = it.specifiers.iter().flatten().map(|specifier| match specifier {
            ImportDeclarationSpecifier::ImportSpecifier(it) => Name {
                local: it.local.name.to_string(),
                imported: Some(it.imported.name().to_string()),
                place: range(it.span),
                is_namespace: false,
                is_type: it.import_kind.is_type(),
                tokens: vec![position(it.local.span), position(it.imported.span())],
            },
            ImportDeclarationSpecifier::ImportDefaultSpecifier(it) => Name {
                local: it.local.name.to_string(),
                imported: None,
                place: range(it.span),
                is_namespace: false,
                is_type: false,
                tokens: vec![position(it.local.span)],
            },
            ImportDeclarationSpecifier::ImportNamespaceSpecifier(it) => Name {
                local: it.local.name.to_string(),
                imported: None,
                place: range(it.span),
                is_namespace: true,
                is_type: false,
                tokens: vec![position(it.local.span)],
            },
        });
        Self {
            names: names.collect(),
            module: string(arena, it.source.value).to_owned(),
            place: range(it.span),
            module_place: range(it.source.span),
            is_type: it.import_kind.is_type(),
        }
    }

    fn quote(&self, text: &str) -> char {
        text[self.module_place.start..].chars().next().unwrap_or('"')
    }

    /// `type clock` where only the word says that it is a type.
    fn text_for(&self, new: &NewName) -> String {
        let word = if new.is_for_types && !self.is_type { "type " } else { "" };
        format!("{word}{}", new.name)
    }

    /// Adds a name to a statement that has its module.
    fn extend(&self, new: &NewName, edits: &mut Edits) {
        let text = edits.text();
        if self.is_type && !new.is_for_types {
            // `import type { A }` becomes `import { type A, clock }`.
            let word = self.place.start + "import".len();
            let end = word + text[word..].find("type").map_or(0, |at| at + "type".len());
            edits.replace(word..end, String::new());
            for name in &self.names[..self.names.len().saturating_sub(1)] {
                let own = &text[name.place.clone()];
                edits.replace(name.place.clone(), format!("type {own}"));
            }
        }
        let written = self.text_for(new);
        let Some(last) = self.names.last() else {
            // `import "./clock"`
            let place = self.place.start..self.place.start + "import".len();
            edits.replace(place, format!("import {{ {written} }} from"));
            return;
        };
        let own = &text[last.place.clone()];
        let own =
            if self.is_type && !new.is_for_types { format!("type {own}") } else { own.to_owned() };
        let after = if last.imported.is_none() {
            format!("{own}, {{ {written} }}")
        } else {
            let line = &text[..last.place.start];
            let indent = &line[line.rfind('\n').map_or(0, |end| end + 1)..];
            let is_alone = indent.chars().all(js::is_space) && !indent.is_empty();
            let line_end = if text.contains("\r\n") { "\r\n" } else { "\n" };
            if is_alone {
                format!("{own},{line_end}{indent}{written}")
            } else {
                format!("{own}, {written}")
            }
        };
        edits.replace(last.place.clone(), after);
    }
}
