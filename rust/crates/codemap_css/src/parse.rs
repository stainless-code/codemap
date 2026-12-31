use std::collections::VecDeque;
use std::convert::Infallible;

use cssparser::{BasicParseErrorKind, CowRcStr, ParseError, Parser, ParserInput, ParserState};
use lightningcss::declaration::DeclarationBlock;
use lightningcss::error::ParserError;
use lightningcss::printer::{Printer, PrinterOptions};
use lightningcss::properties::Property;
use lightningcss::properties::custom::{CustomProperty, CustomPropertyName};
use lightningcss::rules::keyframes::KeyframesName;
use lightningcss::rules::{CssRule, Location};
use lightningcss::selector::{Component, SelectorList};
use lightningcss::stylesheet::{ParserOptions, StyleSheet};
use lightningcss::traits::{AtRuleParser, ToCss};
use lightningcss::visit_types;
use lightningcss::visitor::{Visit, VisitTypes, Visitor};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::push_import;
use crate::rows::{CssClass, CssKeyframes, CssVariable, Stylesheet};
use crate::scan::{self, Declaration, Declarations, LineStarts};

#[derive(Default)]
pub(crate) struct Found {
    pub(crate) sheet: Stylesheet,
    pub(crate) seen: FxHashSet<String>,
    pub(crate) import_places: FxHashSet<usize>,
    pub(crate) import_lines: FxHashMap<(u32, String), u32>,
}

pub(crate) struct Reader<'a> {
    source: &'a str,
    lines: &'a LineStarts,
    is_module: bool,
    found: Found,
    /// The parser doesn't say where a custom property stands.
    declarations: Declarations<'a>,
    /// It reports those of a `@theme` twice: with their rule and on their own.
    theme_places: FxHashMap<String, VecDeque<Place>>,
    rule_line: u32,
}

#[derive(Clone)]
struct Place {
    line: u32,
    value: String,
}

impl<'a> Reader<'a> {
    pub(crate) fn new(
        is_module: bool,
        lines: &'a LineStarts,
        clean: &str,
        source: &'a str,
    ) -> Self {
        Self {
            source,
            lines,
            is_module,
            found: Found::default(),
            declarations: scan::declarations(source, clean, lines),
            theme_places: FxHashMap::default(),
            rule_line: 1,
        }
    }

    pub(crate) fn found(&mut self) -> &mut Found {
        &mut self.found
    }

    pub(crate) fn finish(self) -> Found {
        self.found
    }

    /// Whether the parser could read the file.
    pub(crate) fn read(&mut self, source: &str) -> bool {
        let options = ParserOptions { error_recovery: true, ..ParserOptions::default() };
        match StyleSheet::parse_with(source, options, &mut ThemeParser) {
            Ok(mut sheet) => {
                let Ok(()) = sheet.visit(self);
                true
            }
            Err(_) => false,
        }
    }

    /// The next declaration in the rule with this value. An outer rule comes
    /// before those inside of it, and `!important` before all others.
    fn place_of(&mut self, property: &CustomProperty) -> Place {
        let rule_line = self.rule_line;
        let declarations = self.declarations.get_mut(property.name.as_ref());
        let declarations = declarations.map_or_default(Vec::as_mut_slice);
        let start = declarations.partition_point(|declaration| declaration.line < rule_line);
        let in_rule = &mut declarations[start..];
        let has_value = |declaration: &&mut Declaration| is_value(declaration.value, property);
        let mut free = in_rule.iter_mut().filter(|declaration| !declaration.is_taken);
        let found = match free.find(has_value) {
            Some(free) => Some(free),
            None => in_rule.iter_mut().find(has_value),
        };
        found.map_or_else(
            || Place { line: rule_line, value: printed(property) },
            |declaration| {
                declaration.is_taken = true;
                Place { line: declaration.line, value: scan::on_one_line(declaration.value) }
            },
        )
    }

    fn push_variable(&mut self, property: &CustomProperty, scope: &'static str, place: Place) {
        self.found.sheet.variables.push(CssVariable {
            name: property.name.as_ref().to_owned(),
            value: Some(place.value),
            scope,
            line_number: place.line,
        });
    }

    fn read_variable(&mut self, property: &CustomProperty) {
        let rule_line = self.rule_line;
        let from_theme = self
            .theme_places
            .get_mut(property.name.as_ref())
            .and_then(|places| places.pop_front_if(|place| place.line >= rule_line));
        let place = from_theme.unwrap_or_else(|| self.place_of(property));
        self.push_variable(property, ":root", place);
    }

    fn read_classes(&mut self, selectors: &SelectorList) {
        for selector in &selectors.0 {
            let parts = selector.iter_raw_match_order().as_slice();
            for compound in parts.split(Component::is_combinator).rev() {
                for part in compound {
                    if let Component::Class(name) = part
                        && !self.found.seen.contains(name.0.as_ref())
                    {
                        self.found.seen.insert(name.0.to_string());
                        self.found.sheet.classes.push(CssClass {
                            name: name.0.to_string(),
                            is_module: self.is_module,
                            line_number: self.rule_line,
                        });
                    }
                }
            }
        }
    }

    fn read_import(&mut self, name: &str, place: Location) {
        let line = place.line + 1;
        let offset = self.lines.offset(self.source, place.line as usize, place.column);
        self.found.import_places.extend(offset);
        *self
            .found
            .import_lines
            .entry((line, codemap_text::js::trim(name).to_owned()))
            .or_default() += 1;
        push_import(&mut self.found.sheet.imports, name, line);
    }

    fn read_theme(&mut self, theme: &Theme) {
        self.rule_line = theme.place.line + 1;
        for declaration in &theme.body.declarations {
            let Property::Custom(property) = declaration else {
                continue;
            };
            if !is_variable(property) {
                continue;
            }
            let name = property.name.as_ref();
            let place = self.place_of(property);
            self.theme_places.entry(name.to_owned()).or_default().push_back(place.clone());
            self.push_variable(property, "@theme", place);
        }
    }
}

/// The parser also calls a property custom that it doesn't know, such as `content`.
fn is_variable(property: &CustomProperty) -> bool {
    matches!(property.name, CustomPropertyName::Custom(_))
}

fn is_value(text: &str, property: &CustomProperty) -> bool {
    let mut input = ParserInput::new(text);
    let options = ParserOptions::default();
    let own = CustomProperty::parse(property.name.clone(), &mut Parser::new(&mut input), &options);
    own.is_ok_and(|own| own == *property)
}

/// For a name that isn't written as it is meant, such as `--\61`.
fn printed(property: &CustomProperty) -> String {
    let property = Property::Custom(property.clone());
    property.value_to_css_string(PrinterOptions::default()).unwrap_or_default()
}

impl<'i> Visitor<'i, Theme<'i>> for Reader<'_> {
    type Error = Infallible;

    fn visit_types(&self) -> VisitTypes {
        visit_types!(RULES | PROPERTIES)
    }

    fn visit_rule(&mut self, rule: &mut CssRule<'i, Theme<'i>>) -> Result<(), Infallible> {
        match rule {
            CssRule::Import(import) => self.read_import(&import.url, import.loc),
            CssRule::Style(style) => {
                self.rule_line = style.loc.line + 1;
                self.read_classes(&style.selectors);
            }
            CssRule::Keyframes(keyframes) => {
                self.rule_line = keyframes.loc.line + 1;
                let name = match &keyframes.name {
                    KeyframesName::Ident(name) => name.0.to_string(),
                    KeyframesName::Custom(name) => name.to_string(),
                };
                self.found.sheet.keyframes.push(CssKeyframes { name, line_number: self.rule_line });
            }
            CssRule::Custom(theme) => self.read_theme(theme),
            _ => {}
        }
        rule.visit_children(self)
    }

    /// Not `visit_property`: that one also gets the condition of
    /// `@container style(--x: 9)`, which declares nothing.
    fn visit_declaration_block(
        &mut self,
        block: &mut DeclarationBlock<'i>,
    ) -> Result<(), Infallible> {
        let DeclarationBlock { important_declarations, declarations } = block;
        for property in important_declarations.iter_mut().chain(declarations) {
            if let Property::Custom(custom) = property
                && is_variable(custom)
            {
                self.read_variable(custom);
            }
            property.visit_children(self)?;
        }
        Ok(())
    }
}

/// `@theme` of Tailwind.
#[derive(Clone, Debug)]
pub(crate) struct Theme<'i> {
    body: DeclarationBlock<'i>,
    place: Location,
}

struct ThemeParser;

impl<'i> AtRuleParser<'i> for ThemeParser {
    type Prelude = ();
    type Error = ParserError<'i>;
    type AtRule = Theme<'i>;

    fn parse_prelude<'t>(
        &mut self,
        name: CowRcStr<'i>,
        input: &mut Parser<'i, 't>,
        _options: &ParserOptions<'i>,
    ) -> Result<(), ParseError<'i, ParserError<'i>>> {
        if name.as_ref() == "theme" {
            Ok(())
        } else {
            Err(input.new_error(BasicParseErrorKind::AtRuleInvalid(name)))
        }
    }

    fn parse_block<'t>(
        &mut self,
        (): (),
        start: &ParserState,
        input: &mut Parser<'i, 't>,
        options: &ParserOptions<'i>,
        _is_nested: bool,
    ) -> Result<Theme<'i>, ParseError<'i, ParserError<'i>>> {
        let body = DeclarationBlock::parse(input, options)?;
        let place = start.source_location();
        Ok(Theme {
            body,
            place: Location {
                source_index: options.source_index,
                line: place.line,
                column: place.column,
            },
        })
    }
}

impl ToCss for Theme<'_> {
    fn to_css<W: std::fmt::Write>(
        &self,
        _dest: &mut Printer<W>,
    ) -> Result<(), lightningcss::error::PrinterError> {
        Ok(())
    }
}

impl<'i, V: Visitor<'i, Self>> Visit<'i, Self, V> for Theme<'i> {
    const CHILD_TYPES: VisitTypes = VisitTypes::PROPERTIES;

    fn visit_children(&mut self, visitor: &mut V) -> Result<(), V::Error> {
        self.body.visit(visitor)
    }
}
