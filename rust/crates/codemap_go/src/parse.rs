//! From a text to its tree, also for a file that is broken: the parser stops at
//! the first mistake, but an edit seldom breaks more than one function.

use std::borrow::Cow;

use codemap_facts::ParseError;
use codemap_text::count;
use gosyn::ast::File;
use gosyn::token::{LitKind, Token, TokenKind};
use gosyn::{Error, TokenSpan};

use crate::depth;
use crate::scan::{Piece, long_texts, missing_ends, pieces};

/// So that a declaration alone is a file. Its length is taken off all places.
const PACKAGE: &str = "package p;";
/// A line that begins like this begins a declaration, as `gofmt` writes it.
const DECLARATIONS: [&str; 5] = ["func", "type", "var", "const", "import"];
/// Lines with a mistake that are left out of one declaration.
const MOST_LINES_LEFT_OUT: usize = 5;
/// The first ends of a line with `{` that may be the one of a declaration.
const MOST_HEADS: usize = 4;

/// The tree of a file, without what can't be read.
pub(crate) struct Parsed {
    pub(crate) file: File,
    pub(crate) places: Places,
    /// Not empty if something is left out, or may be.
    pub(crate) errors: Vec<ParseError>,
}

/// Where the parser says something is, as bytes of the source. It counts
/// characters.
pub(crate) struct Places {
    /// The byte of each character. Nothing if they are the same.
    bytes: Option<Vec<u32>>,
    pub(crate) tokens: Vec<TokenSpan>,
    /// In front of the text that was parsed.
    added: usize,
}

impl Places {
    fn of(source: &str, tokens: Vec<TokenSpan>, added: usize) -> Self {
        let bytes = (!source.is_ascii()).then(|| {
            let starts = source.char_indices().map(|(at, _)| count(at));
            starts.chain([count(source.len())]).collect()
        });
        Self { bytes, tokens, added }
    }

    /// The byte at a place of the parser.
    pub(crate) fn byte(&self, place: usize) -> u32 {
        let place = place.saturating_sub(self.added);
        self.bytes.as_ref().map_or_else(|| count(place), |bytes| bytes[place.min(bytes.len() - 1)])
    }

    /// The place after the token that starts at one.
    pub(crate) fn end_of_token(&self, start: usize) -> usize {
        let found = self.tokens.binary_search_by_key(&start, |token| token.start);
        found.map_or(start + 1, |token| self.tokens[token].end)
    }

    /// The last token in front of a place that isn't a comment.
    pub(crate) fn before(&self, place: usize) -> Option<TokenSpan> {
        let before = self.between(self.added, place);
        before.iter().rfind(|token| token.kind != TokenKind::Comment).copied()
    }

    /// The tokens of the source from one place to another.
    pub(crate) fn between(&self, start: usize, end: usize) -> &[TokenSpan] {
        let first = self.tokens.partition_point(|token| token.start < start);
        let last = self.tokens.partition_point(|token| token.start < end);
        &self.tokens[first..last]
    }

    /// Without what was put in front.
    pub(crate) fn all(&self) -> &[TokenSpan] {
        self.between(self.added, usize::MAX)
    }
}

/// Gives `read` the tree. `Err` if nothing of the file can be read.
pub(crate) fn with_tree<T>(
    source: &str,
    read: &mut dyn FnMut(&Parsed) -> T,
) -> Result<T, Vec<ParseError>> {
    // Some editors put a mark in front that says how the text is stored.
    let text = match source.strip_prefix('\u{feff}') {
        Some(text) => Cow::Owned(format!(" {text}")),
        None => Cow::Borrowed(source),
    };
    let first = match on_tree(&text, &mut |(file, tokens)| {
        read(&Parsed { file, places: Places::of(source, tokens, 0), errors: Vec::new() })
    }) {
        Ok(found) => return Ok(found),
        Err(mistake) => mistake,
    };
    let Mended { text, added, mistakes } = Mended::of(&text);
    // The first one is what the parser stopped at before.
    let mut errors: Vec<ParseError> = std::iter::once(&first)
        .chain(mistakes.iter().skip(1))
        .map(|one| one.error_in(source))
        .collect();
    errors.truncate(crate::MOST_ERRORS);
    let mut errors = Some(errors);
    let found = on_tree(&text, &mut |(file, tokens)| {
        let errors = errors.take().unwrap_or_default();
        read(&Parsed { file, places: Places::of(source, tokens, added), errors })
    });
    found.map_err(|_| errors.unwrap_or_default())
}

type Tree = (File, Vec<TokenSpan>);

/// `read` takes the tree, because its end needs as much of the stack as its start.
fn on_tree<T>(text: &str, read: &mut dyn FnMut(Tree) -> T) -> Result<T, Mistake> {
    let found = depth::with_stack(text, || {
        gosyn::parse_source_with_tokens(text).map(&mut *read).map_err(|error| Mistake::of(&error))
    });
    found.unwrap_or_else(|| {
        Err(Mistake { line: 0, column: 0, message: "nested too deeply to parse".to_owned() })
    })
}

/// A place in a text that the parser got, and what is wrong there.
struct Mistake {
    /// From 0.
    line: usize,
    /// In characters.
    column: usize,
    message: String,
}

impl Mistake {
    fn of(error: &impl AsRef<dyn std::error::Error + Send + Sync>) -> Self {
        let ((line, column), message) = match error.as_ref().downcast_ref::<Error>() {
            Some(Error::UnexpectedToken { location, expect, actual, .. }) => {
                let wanted: Vec<_> = expect.iter().map(|kind| shown_kind(*kind)).collect();
                let wanted = if wanted.is_empty() {
                    String::new()
                } else {
                    format!("expected {}, ", wanted.join(" or "))
                };
                let found = actual.as_ref().map_or_else(|| "the end of the file".to_owned(), shown);
                (*location, format!("{wanted}found {found}"))
            }
            // It writes "mission" for "missing".
            Some(Error::Else { location, reason, .. }) => {
                (*location, reason.replace("mission", "missing"))
            }
            _ => ((1, 0), error.as_ref().to_string()),
        };
        Self { line: line.saturating_sub(1), column, message }
    }

    fn error_in(&self, source: &str) -> ParseError {
        let line = source.split('\n').nth(self.line).unwrap_or_default();
        let column = line.chars().take(self.column).map(|c| count(c.len_utf16())).sum();
        let message = self.message.clone();
        ParseError { line: count(self.line) + 1, column, message, line_end: None }
    }
}

fn shown(token: &Token) -> String {
    match token {
        Token::Literal(_, text) if text.contains('\n') || text.len() > 40 => {
            "a long text".to_owned()
        }
        Token::Literal(_, text) => format!("`{text}`"),
        Token::Comment(_) => "a comment".to_owned(),
        Token::Keyword(_) | Token::Operator(_) => shown_kind(token.kind()),
    }
}

fn shown_kind(kind: TokenKind) -> String {
    match kind {
        TokenKind::Operator(gosyn::token::Operator::SemiColon) => {
            "the end of the statement".to_owned()
        }
        TokenKind::Operator(operator) => format!("`{}`", <&str>::from(operator)),
        TokenKind::Keyword(word) => format!("`{}`", <&str>::from(word)),
        TokenKind::Literal(LitKind::Ident) => "a name".to_owned(),
        TokenKind::Literal(_) => "a value".to_owned(),
        TokenKind::Comment => "a comment".to_owned(),
    }
}

/// A broken file without what is broken: as many characters, but some are blank.
struct Mended {
    text: String,
    added: usize,
    /// One for each part with some.
    mistakes: Vec<Mistake>,
}

impl Mended {
    fn of(text: &str) -> Self {
        let mut parts = parts_of(text).into_iter().peekable();
        let head = parts.next().unwrap_or_default();
        let mut mended = Self { text: String::new(), added: 0, mistakes: Vec::new() };
        if check(head).is_ok() {
            mended.text.push_str(head);
        } else {
            mended.text.push_str(PACKAGE);
            mended.text.push_str(&blank(head));
            mended.added = PACKAGE.len();
        }
        let mut line = lines_in(head);
        let mut can_import = true;
        while let Some(part) = parts.next() {
            let is_import = part.split('\n').any(|line| line.starts_with("import"));
            can_import &= is_import;
            let is_last = parts.peek().is_none();
            let mistake = match mend(part, is_last) {
                Ok(()) if is_import && !can_import => {
                    mended.text.push_str(&blank(part));
                    None
                }
                Ok(()) => {
                    mended.text.push_str(part);
                    None
                }
                Err((text, mistake)) => {
                    mended.text.push_str(&text);
                    Some(mistake)
                }
            };
            mended.mistakes.extend(mistake.map(|one| Mistake { line: one.line + line, ..one }));
            line += lines_in(part);
        }
        mended
    }
}

fn lines_in(text: &str) -> usize {
    text.matches('\n').count()
}

/// The head of a file up to its first declaration, then each declaration with the
/// comments right above it.
fn parts_of(text: &str) -> Vec<&str> {
    let mut texts = long_texts(text).into_iter().peekable();
    let mut parts = Vec::new();
    let (mut start, mut at) = (0, 0);
    // Where the comments begin that end right above.
    let mut comment = None;
    for line in text.split_inclusive('\n') {
        while texts.next_if(|text| text.end <= at).is_some() {}
        let is_in_text = texts.peek().is_some_and(|text| text.contains(&at));
        let first = line.split([' ', '\t', '(']).next().unwrap_or_default();
        if DECLARATIONS.contains(&first) && !is_in_text {
            let begins = comment.unwrap_or(at);
            parts.push(&text[start..begins]);
            start = begins;
        }
        comment = if line.starts_with("//") { comment.or(Some(at)) } else { None };
        at += line.len();
    }
    parts.push(&text[start..]);
    parts
}

fn check(file: &str) -> Result<(), Mistake> {
    on_tree(file, &mut |_| ())
}

fn check_part(part: &str) -> Result<(), Mistake> {
    check(&format!("{PACKAGE}{part}")).map_err(|mistake| match mistake {
        Mistake { line: 0, column, message } => {
            Mistake { line: 0, column: column.saturating_sub(PACKAGE.len()), message }
        }
        mistake => mistake,
    })
}

/// `Err` with what is left of a declaration that is broken. The last one of a file
/// may become longer.
fn mend(part: &str, is_last: bool) -> Result<(), (String, Mistake)> {
    let Err(first) = check_part(part) else { return Ok(()) };
    let mut text = part.to_owned();
    let mut line = first.line;
    for _ in 0..MOST_LINES_LEFT_OUT {
        // At the end, something before it is missing.
        let is_end = text.split('\n').nth(line).is_none_or(|text| text.starts_with('}'));
        if line == 0 || is_end {
            break;
        }
        text = without_line(&text, line);
        match check_part(&text) {
            Ok(()) => return Err((text, first)),
            Err(mistake) if mistake.line == line => break,
            Err(mistake) => line = mistake.line,
        }
    }
    let last = lines_in(part.trim_ascii_end());
    let guesses = with_one_more_brace(part)
        .into_iter()
        .chain(with_ends(part))
        .chain(with_ends(&without_line(part, last)))
        .chain(only_heads(part))
        .chain(only_name(part));
    // What follows would move, and with it all its places.
    let characters = part.chars().count();
    let fits = |text: &String| is_last || text.chars().count() == characters;
    let rest = guesses.into_iter().find(|text| fits(text) && check_part(text).is_ok());
    Err((rest.unwrap_or_else(|| blank(part)), first))
}

fn blank(text: &str) -> String {
    text.chars().map(|c| if c == '\n' { c } else { ' ' }).collect()
}

fn without_line(text: &str, line: usize) -> String {
    let lines = text.split_inclusive('\n').enumerate();
    lines.map(|(at, text)| if at == line { blank(text) } else { text.to_owned() }).collect()
}

/// A `}` is missing somewhere. Nobody knows where, so it goes in front of the last.
fn with_one_more_brace(part: &str) -> Option<String> {
    let (before, last) = part.trim_ascii_end().rsplit_once('\n')?;
    let after = &part[part.trim_ascii_end().len()..];
    last.starts_with('}').then(|| format!("{before}}}{last}{after}"))
}

/// With all brackets closed at the end.
fn with_ends(part: &str) -> Option<String> {
    let code = part.trim_ascii_end();
    let ends = missing_ends(code);
    let after: String = part[code.len()..].chars().skip(ends.len() + 1).collect();
    (!ends.is_empty()).then(|| format!("{code}\n{ends}{after}"))
}

/// `func save(a int) {` and the last `}`, with nothing between them.
fn only_heads(part: &str) -> Vec<String> {
    // Without the comments above it.
    let ends = part.match_indices('\n').map(|(at, _)| at);
    let is_comment = |end: &usize| {
        let start = part[..*end].rfind('\n').map_or(0, |before| before + 1);
        part[start..].starts_with("//")
    };
    let ends = ends.skip_while(is_comment).take(MOST_HEADS);
    let heads = ends.flat_map(|end| {
        let head = part[..end].trim_end_matches('\r');
        let body = &part[head.len()..];
        let open = if head.ends_with('{') { "" } else { "{" };
        // `func save(a int)` may stand alone.
        [with_empty_body(head, open, body), format!("{head}{}", blank(body))]
    });
    heads.collect()
}

/// `open` and the end take the place of what was in the body.
fn with_empty_body(head: &str, open: &str, body: &str) -> String {
    let characters = body.chars().count();
    let last = body.rfind('}').unwrap_or_else(|| body.trim_ascii_end().len());
    let end = body[..last].chars().count().max(open.len());
    let blank: Vec<char> = blank(body).chars().collect();
    let between = blank[open.len().min(characters)..end.min(characters)].iter();
    let after = blank[(end + 1).min(characters)..].iter();
    format!("{head}{open}{}}}{}", between.collect::<String>(), after.collect::<String>())
}

/// `func (s *Store) save() {}`, if even the parameters are broken.
fn only_name(part: &str) -> Option<String> {
    let mut depth = 0_i32;
    let mut words = pieces(part).filter_map(|(place, piece)| {
        match piece {
            Piece::Sign(b'(') => depth += 1,
            Piece::Sign(b')') => depth -= 1,
            Piece::Word(word) if depth == 0 => return Some((place.end, word)),
            _ => {}
        }
        None
    });
    let (_, "func") = words.next()? else { return None };
    let (end, _) = words.next()?;
    let (head, body) = part.split_at(end);
    Some(with_empty_body(head, "(){", body))
}
