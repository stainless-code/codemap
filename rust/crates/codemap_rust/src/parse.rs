//! Text to tree. `SourceFile::parse` would do the same, but it leaves the end of each
//! tree to a thread of its own, and deeply nested code fills the stack of that one.
//! So this puts the tree together from the public parts, and it ends where it began.

use codemap_text::Lines;
use ra_ap_parser::{Edition, LexedStr, StrStep, TopEntryPoint};
use ra_ap_syntax::{SyntaxKind, SyntaxNode};
use rowan::GreenNodeBuilder;

/// It reads the older ones too, apart from names such as `async`.
const EDITION: Edition = Edition::Edition2024;

/// A file with many mistakes says enough with these.
const MOST_ERRORS: usize = 20;

pub(crate) struct Parsed {
    pub(crate) root: SyntaxNode,
    /// With the place in the text.
    errors: Vec<(usize, String)>,
}

pub(crate) fn parse(text: &str) -> Parsed {
    let lexed = LexedStr::new(EDITION, text);
    let output = TopEntryPoint::SourceFile.parse(&lexed.to_input(EDITION));
    let mut tree = GreenNodeBuilder::new();
    let mut errors: Vec<_> =
        lexed.errors().map(|(token, text)| (lexed.text_start(token), text.to_owned())).collect();
    let raw = |kind: SyntaxKind| rowan::SyntaxKind(kind.into());
    lexed.intersperse_trivia(&output, &mut |step| match step {
        StrStep::Token { kind, text } => tree.token(raw(kind), text),
        StrStep::Enter { kind } => tree.start_node(raw(kind)),
        StrStep::Exit => tree.finish_node(),
        StrStep::Error { msg, pos } => errors.push((pos, msg.to_owned())),
    });
    // In a macro, the parser takes any sign, also a `\` that is left of a text.
    let is_unknown = |&token: &usize| lexed.kind(token) == SyntaxKind::ERROR;
    if errors.is_empty()
        && let Some(token) = (0..lexed.len()).find(is_unknown)
    {
        errors.push((lexed.text_start(token), "unknown sign".to_owned()));
    }
    errors.sort();
    Parsed { root: SyntaxNode::new_root(tree.finish()), errors }
}

impl Parsed {
    pub(crate) fn is_valid(&self) -> bool {
        self.errors.is_empty()
    }

    pub(crate) fn errors(&self, lines: &Lines) -> Vec<codemap_facts::ParseError> {
        let errors = self.errors.iter().take(MOST_ERRORS).map(|(at, message)| {
            let at = lines.position(codemap_text::count(*at));
            let message = message.clone();
            codemap_facts::ParseError { line: at.line, column: at.column, message, line_end: None }
        });
        errors.collect()
    }
}
