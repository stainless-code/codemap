use regex_automata::meta;
use regex_syntax::hir::{Class, ClassUnicode, ClassUnicodeRange, Hir, Look, Repetition};

/// A regular expression of JavaScript, without its spelling.
#[derive(Debug)]
pub(super) enum Node {
    /// One character of these.
    Class(ClassUnicode),
    Start,
    End,
    /// `\b`, or `\B` if it is inside of a word or of a gap.
    Boundary {
        is_inside: bool,
        /// Then `ſ` and the sign for Kelvin belong to words too.
        any_case: bool,
    },
    Look {
        is_behind: bool,
        is_negative: bool,
        node: Box<Self>,
    },
    Repeat {
        node: Box<Self>,
        min: u32,
        max: Option<u32>,
        is_greedy: bool,
    },
    /// Numbered from 0.
    Group {
        number: usize,
        node: Box<Self>,
    },
    /// The text of the one of these groups that has one.
    Same {
        groups: Vec<usize>,
        any_case: bool,
    },
    Sequence(Vec<Self>),
    Choice(Vec<Self>),
}

pub(super) fn one_of(ranges: &[(char, char)]) -> ClassUnicode {
    ClassUnicode::new(ranges.iter().map(|&(first, last)| ClassUnicodeRange::new(first, last)))
}

impl Node {
    /// Whether an engine that never goes back can match it.
    pub(super) fn is_simple(&self) -> bool {
        match self {
            Self::Class(_) | Self::Start | Self::End => true,
            Self::Boundary { is_inside, any_case } => !is_inside && !any_case,
            Self::Look { .. } | Self::Same { .. } => false,
            // JavaScript takes back a round that matched nothing: `(|a)?` finds an `a`.
            Self::Repeat { node, .. } => node.is_simple() && !node.may_be_empty(),
            Self::Group { node, .. } => node.is_simple(),
            Self::Sequence(nodes) | Self::Choice(nodes) => nodes.iter().all(Self::is_simple),
        }
    }

    fn may_be_empty(&self) -> bool {
        match self {
            Self::Class(_) => false,
            Self::Repeat { node, min, .. } => *min == 0 || node.may_be_empty(),
            Self::Group { node, .. } => node.may_be_empty(),
            Self::Sequence(nodes) => nodes.iter().all(Self::may_be_empty),
            Self::Choice(nodes) => nodes.iter().any(Self::may_be_empty),
            _ => true,
        }
    }

    fn has_end(&self) -> bool {
        match self {
            Self::End => true,
            Self::Repeat { node, .. } | Self::Group { node, .. } => node.has_end(),
            Self::Sequence(nodes) | Self::Choice(nodes) => nodes.iter().any(Self::has_end),
            _ => false,
        }
    }

    /// Finds the lines of a file that may match: all that do, and maybe others.
    pub(super) fn in_file(nodes: &[Self]) -> Option<meta::Regex> {
        let choices = nodes.iter().map(|node| InFile::default().read(node)).collect();
        build(&Hir::alternation(choices))
    }

    /// For one line, and only for a simple one.
    pub(super) fn in_line(&self) -> Option<meta::Regex> {
        build(&self.exactly())
    }

    fn exactly(&self) -> Hir {
        let all = |nodes: &[Self]| nodes.iter().map(Self::exactly).collect();
        match self {
            Self::Class(class) => Hir::class(Class::Unicode(class.clone())),
            Self::Start => Hir::look(Look::Start),
            Self::End => Hir::look(Look::End),
            Self::Boundary { is_inside: false, any_case: false } => Hir::look(Look::WordAscii),
            Self::Boundary { .. } | Self::Look { .. } | Self::Same { .. } => {
                unreachable!("not in a simple one")
            }
            Self::Repeat { node, min, max, is_greedy } => {
                repeat(node.exactly(), *min, *max, *is_greedy)
            }
            Self::Group { node, .. } => node.exactly(),
            Self::Sequence(nodes) => Hir::concat(all(nodes)),
            Self::Choice(nodes) => Hir::alternation(all(nodes)),
        }
    }
}

/// Turns an expression for one line into one for the whole file. What can't be
/// said there is left out, so it matches more.
#[derive(Clone, Copy, Default)]
struct InFile {
    /// The file may have a CR between the end of the line and its line break. So
    /// what stands behind the end sees another place.
    is_behind_end: bool,
}

impl InFile {
    fn read(&mut self, node: &Node) -> Hir {
        let look = |look, is_known: bool| if is_known { Hir::look(look) } else { Hir::empty() };
        match node {
            Node::Class(class) => {
                let mut class = class.clone();
                class.difference(&one_of(&[('\n', '\n')]));
                Hir::class(Class::Unicode(class))
            }
            Node::Start => look(Look::StartLF, !self.is_behind_end),
            Node::Boundary { is_inside, any_case } => {
                look(Look::WordAscii, !is_inside && !any_case && !self.is_behind_end)
            }
            Node::End => {
                self.is_behind_end = true;
                let cr = Hir::literal(*b"\r");
                Hir::concat(vec![repeat(cr, 0, Some(1), true), Hir::look(Look::EndLF)])
            }
            Node::Look { .. } => Hir::empty(),
            Node::Same { .. } => {
                let mut any = one_of(&[('\n', '\n')]);
                any.negate();
                repeat(Hir::class(Class::Unicode(any)), 0, None, true)
            }
            Node::Repeat { node, min, max, is_greedy } => {
                // The next round stands behind this one.
                self.is_behind_end |= node.has_end();
                repeat(self.read(node), *min, *max, *is_greedy)
            }
            Node::Group { node, .. } => self.read(node),
            Node::Sequence(nodes) => {
                Hir::concat(nodes.iter().map(|node| self.read(node)).collect())
            }
            Node::Choice(nodes) => {
                let before = *self;
                let choices = nodes.iter().map(|node| {
                    let mut choice = before;
                    let read = choice.read(node);
                    self.is_behind_end |= choice.is_behind_end;
                    read
                });
                Hir::alternation(choices.collect())
            }
        }
    }
}

fn repeat(node: Hir, min: u32, max: Option<u32>, greedy: bool) -> Hir {
    Hir::repetition(Repetition { min, max, greedy, sub: Box::new(node) })
}

const LARGEST: usize = 10 * 1024 * 1024;

/// Nothing if it would take too much memory.
fn build(hir: &Hir) -> Option<meta::Regex> {
    let limits = meta::Config::new().nfa_size_limit(Some(LARGEST));
    meta::Builder::new().configure(limits).build_from_hir(hir).ok()
}
