use std::fmt::Write;

use codemap_text::js;
use oxc::allocator::Allocator;
use oxc::diagnostics::OxcDiagnostic;
use oxc::regular_expression::ast::{
    Alternative, BoundaryAssertionKind, CapturingGroup, Character, CharacterClass,
    CharacterClassContents, CharacterClassEscapeKind, Disjunction, IgnoreGroup,
    LookAroundAssertionKind, Modifier, Quantifier, Term, UnicodePropertyEscape,
};
use oxc::regular_expression::visit::{Visit, walk};
use oxc::regular_expression::{LiteralParser, Options};
use regex_syntax::hir::{Class, ClassUnicode, HirKind};

use super::node::{Node, one_of};

/// The text of a person who may not know that JavaScript refuses `\-`.
fn with_known_escapes(text: &str) -> Result<String, String> {
    let mut known = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            known.push(c);
            continue;
        }
        match chars.next() {
            Some(c) if r##" !"#%&',-:;=@_`~"##.contains(c) => {
                write!(known, "\\x{:x}", u32::from(c)).expect("a string takes any text");
            }
            // oxc doesn't refuse it.
            Some('0') if chars.peek().is_some_and(char::is_ascii_digit) => {
                return Err("Invalid decimal escape".to_owned());
            }
            next => {
                known.push('\\');
                known.extend(next);
            }
        }
    }
    Ok(known)
}

/// More would take a lot of stack.
const DEEPEST: usize = 200;

/// The error is the reason why JavaScript refuses it.
pub(super) fn read(text: &str, any_case: bool) -> Result<Node, String> {
    if depth(text) > DEEPEST {
        return Err("nested too deeply".to_owned());
    }
    let arena = Allocator::new();
    let text = with_known_escapes(text)?;
    let pattern = LiteralParser::new(&arena, &text, Some("u"), Options::default())
        .parse()
        .map_err(|error| reason(&error))?;
    let mut names = Names::default();
    names.visit_pattern(&pattern);
    let mut reader = Reader { names: names.0, groups: 0, any_case, is_dot_all: false };
    reader.choice(&pattern.body)
}

/// At most how deep the groups are. Text counts like code.
fn depth(text: &str) -> usize {
    let mut depth: usize = 0;
    let mut most = 0;
    for byte in text.bytes() {
        match byte {
            b'(' => depth += 1,
            b')' => depth = depth.saturating_sub(1),
            _ => {}
        }
        most = most.max(depth);
    }
    most
}

fn reason(error: &OxcDiagnostic) -> String {
    let message = error.message.to_string();
    message.strip_prefix("Invalid regular expression: ").unwrap_or(&message).to_owned()
}

/// The name of each group with a number, in their order.
#[derive(Default)]
struct Names(Vec<Option<String>>);

impl<'a> Visit<'a> for Names {
    fn visit_capturing_group(&mut self, group: &CapturingGroup<'a>) {
        self.0.push(group.name.map(|name| name.to_string()));
        walk::walk_capturing_group(self, group);
    }
}

struct Reader {
    names: Vec<Option<String>>,
    /// How many were read so far.
    groups: usize,
    any_case: bool,
    is_dot_all: bool,
}

impl Reader {
    fn choice(&mut self, choice: &Disjunction) -> Result<Node, String> {
        let mut read: Vec<_> =
            choice.body.iter().map(|one| self.sequence(one)).collect::<Result<_, _>>()?;
        Ok(if read.len() == 1 { read.remove(0) } else { Node::Choice(read) })
    }

    fn sequence(&mut self, sequence: &Alternative) -> Result<Node, String> {
        sequence
            .body
            .iter()
            .map(|term| self.term(term))
            .collect::<Result<_, _>>()
            .map(Node::Sequence)
    }

    fn term(&mut self, term: &Term) -> Result<Node, String> {
        Ok(match term {
            Term::BoundaryAssertion(boundary) => match boundary.kind {
                BoundaryAssertionKind::Start | BoundaryAssertionKind::StartBuffer => Node::Start,
                BoundaryAssertionKind::End
                | BoundaryAssertionKind::EndBuffer
                | BoundaryAssertionKind::EndBufferOptionalNewline => Node::End,
                BoundaryAssertionKind::Boundary => {
                    Node::Boundary { is_inside: false, any_case: self.any_case }
                }
                BoundaryAssertionKind::NegativeBoundary => {
                    Node::Boundary { is_inside: true, any_case: self.any_case }
                }
            },
            Term::LookAroundAssertion(look) => {
                use LookAroundAssertionKind::{Lookbehind, NegativeLookahead, NegativeLookbehind};
                Node::Look {
                    is_behind: matches!(look.kind, Lookbehind | NegativeLookbehind),
                    is_negative: matches!(look.kind, NegativeLookahead | NegativeLookbehind),
                    node: Box::new(self.choice(&look.body)?),
                }
            }
            Term::Quantifier(quantifier) => self.repeat(quantifier)?,
            Term::Character(character) => {
                Node::Class(self.in_asked_case(ClassUnicode::new(range_of(character))))
            }
            Term::Dot(_) => {
                let ends: &[_] = if self.is_dot_all {
                    &[]
                } else {
                    &[('\n', '\n'), ('\r', '\r'), ('\u{2028}', '\u{2029}')]
                };
                let mut class = one_of(ends);
                class.negate();
                Node::Class(class)
            }
            Term::CharacterClassEscape(escape) => Node::Class(self.escaped(escape.kind)),
            Term::UnicodePropertyEscape(property) => {
                Node::Class(self.in_asked_case(having(property)?))
            }
            Term::CharacterClass(class) => Node::Class(self.class(class)?),
            Term::CapturingGroup(group) => {
                let number = self.groups;
                self.groups += 1;
                Node::Group { number, node: Box::new(self.choice(&group.body)?) }
            }
            Term::IgnoreGroup(group) => self.group_without_number(group)?,
            Term::IndexedReference(reference) => {
                let groups = vec![reference.index as usize - 1];
                Node::Same { groups, any_case: self.any_case }
            }
            Term::NamedReference(reference) => {
                let is_meant = |name: &Option<String>| name.as_deref() == Some(&*reference.name);
                let numbers = self.names.iter().enumerate();
                let groups =
                    numbers.filter(|(_, name)| is_meant(name)).map(|(number, _)| number).collect();
                Node::Same { groups, any_case: self.any_case }
            }
        })
    }

    fn repeat(&mut self, quantifier: &Quantifier) -> Result<Node, String> {
        let number = |count: u64| u32::try_from(count).unwrap_or(u32::MAX);
        Ok(Node::Repeat {
            min: number(quantifier.min),
            max: quantifier.max.map(number),
            is_greedy: quantifier.greedy,
            node: Box::new(self.term(&quantifier.body)?),
        })
    }

    /// `(?:…)`, or `(?i-s:…)`. `m` changes nothing within one line.
    fn group_without_number(&mut self, group: &IgnoreGroup) -> Result<Node, String> {
        let outside = (self.any_case, self.is_dot_all);
        if let Some(modifiers) = &group.modifiers {
            let change = |is_on: bool, one: Modifier| {
                (is_on || modifiers.enabling.contains(one)) && !modifiers.disabling.contains(one)
            };
            self.any_case = change(self.any_case, Modifier::I);
            self.is_dot_all = change(self.is_dot_all, Modifier::S);
        }
        let node = self.choice(&group.body);
        (self.any_case, self.is_dot_all) = outside;
        node
    }

    fn class(&self, class: &CharacterClass) -> Result<ClassUnicode, String> {
        let mut all = ClassUnicode::empty();
        for part in &class.body {
            all.union(&match part {
                CharacterClassContents::CharacterClassRange(range) => {
                    let (first, last) = (range.min.value, range.max.value);
                    one_of(&known_characters(first, last))
                }
                CharacterClassContents::CharacterClassEscape(escape) => self.escaped(escape.kind),
                CharacterClassContents::UnicodePropertyEscape(property) => having(property)?,
                CharacterClassContents::Character(character) => {
                    ClassUnicode::new(range_of(character))
                }
                // Only with the flag `v`.
                CharacterClassContents::NestedCharacterClass(inner) => self.class(inner)?,
                CharacterClassContents::ClassStringDisjunction(_) => ClassUnicode::empty(),
            });
        }
        let mut all = self.in_asked_case(all);
        if class.negative {
            all.negate();
        }
        Ok(all)
    }

    /// `\d` and the like. Their opposite is taken last, so `\W` in any case has
    /// neither `s` nor `ſ`.
    fn escaped(&self, kind: CharacterClassEscapeKind) -> ClassUnicode {
        use CharacterClassEscapeKind::{D, NegativeD, NegativeS, NegativeW, S, W};
        let class = match kind {
            D | NegativeD => one_of(&[('0', '9')]),
            W | NegativeW => one_of(&[('0', '9'), ('A', 'Z'), ('_', '_'), ('a', 'z')]),
            S | NegativeS => {
                let spaces: Vec<_> =
                    ('\0'..='\u{feff}').filter(|c| js::is_space(*c)).map(|c| (c, c)).collect();
                one_of(&spaces)
            }
        };
        let mut class = self.in_asked_case(class);
        if matches!(kind, NegativeD | NegativeS | NegativeW) {
            class.negate();
        }
        class
    }

    fn in_asked_case(&self, mut class: ClassUnicode) -> ClassUnicode {
        if self.any_case {
            class.case_fold_simple();
        }
        class
    }
}

fn range_of(character: &Character) -> Vec<regex_syntax::hir::ClassUnicodeRange> {
    one_of(&known_characters(character.value, character.value)).ranges().to_vec()
}

/// Halves of a surrogate pair are in no text that was read from a file.
fn known_characters(first: u32, last: u32) -> Vec<(char, char)> {
    let first = char::from_u32(first).unwrap_or('\u{e000}');
    let last = char::from_u32(last).unwrap_or('\u{d7ff}');
    if first <= last { vec![(first, last)] } else { Vec::new() }
}

/// `\p{…}`
fn having(property: &UnicodePropertyEscape) -> Result<ClassUnicode, String> {
    let value = property.value.map_or_else(String::new, |value| format!("={value}"));
    let sign = if property.negative { 'P' } else { 'p' };
    let escape = format!("\\{sign}{{{}{value}}}", property.name);
    let unknown = || format!("{escape} isn't known here");
    let hir = regex_syntax::parse(&escape).map_err(|_| unknown())?;
    match hir.into_kind() {
        HirKind::Class(Class::Unicode(class)) => Ok(class),
        HirKind::Literal(only) => {
            let only = std::str::from_utf8(&only.0).ok().and_then(|text| text.chars().next());
            only.map(|c| one_of(&[(c, c)])).ok_or_else(unknown)
        }
        _ => Err(unknown()),
    }
}
