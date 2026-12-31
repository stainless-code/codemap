//! The import statements of a file and its exports from other modules, and how
//! names come into them and leave them.

use std::ops::Range;

use codemap_js::oxc::allocator::Box;
use codemap_js::oxc::ast::ast::{
    ExportNamedDeclaration, ExportSpecifier, ImportDeclarationSpecifier, ImportOrExportKind,
    Statement, StringLiteral, WithClause,
};
use codemap_js::oxc::semantic::SymbolId;
use codemap_js::oxc::span::GetSpan;
use codemap_js::oxc::syntax::identifier::is_identifier_name;
use codemap_js::{Allocator, string};
use codemap_text::js;

use super::code::Code;
use super::edits::{Edits, range};
use super::pieces::{is_blank, is_first_on_line, line_start, whole_lines};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Way {
    Import,
    /// `export { a } from "./a"`
    Export,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Taken {
    Default,
    /// `* as a`
    All,
    /// As the module calls it.
    Name(String),
}

/// One name that a statement takes from its module.
#[derive(Clone, Debug)]
pub(super) struct Name {
    pub(super) taken: Taken,
    /// What the file calls it, or what it exports it as.
    pub(super) own: String,
    pub(super) is_type: bool,
    pub(super) symbol: Option<SymbolId>,
    place: Range<usize>,
}

#[derive(Clone, Debug)]
pub(super) struct Link {
    pub(super) way: Way,
    pub(super) names: Vec<Name>,
    pub(super) module: String,
    pub(super) place: Range<usize>,
    /// ` with { type: "json" }`
    pub(super) attributes: String,
    /// `import type`
    pub(super) is_type: bool,
    /// `export * from "./a"`
    pub(super) is_star: bool,
    /// `import defer`, which codemap doesn't write.
    pub(super) is_special: bool,
    /// `// @ts-expect-error` and the like on the line above.
    note: Option<Range<usize>>,
    /// With its quotes.
    module_place: Range<usize>,
}

/// A name that a file needs from a module.
#[derive(Clone, Debug)]
pub(super) struct Wanted {
    pub(super) way: Way,
    pub(super) taken: Taken,
    pub(super) own: String,
    pub(super) is_type: bool,
    /// `{ type a }`: the word is at the name, not at the statement.
    pub(super) is_marked: bool,
    pub(super) module: String,
    pub(super) attributes: String,
    /// A comment for the compiler above the statement.
    pub(super) note: String,
}

/// A statement on its way to a new text.
#[derive(Clone, Debug)]
pub(super) struct Open<'l> {
    pub(super) link: &'l Link,
    /// The places of the names that leave it.
    pub(super) gone: Vec<usize>,
}

/// How a file writes its imports.
#[derive(Clone, Copy, Debug)]
pub(super) struct Style {
    quote: char,
    has_semicolon: bool,
    has_spaces: bool,
    pub(super) line_end: &'static str,
    /// A tab, or how many spaces.
    indent: (char, usize),
    /// A longer list of names gets a line for each.
    width: usize,
}

/// What most formatters allow, unless the file has longer lines itself.
const USUAL_WIDTH: usize = 80;

pub(super) fn links_of(arena: &Allocator, code: &Code) -> Vec<Link> {
    let body = code.program().body.iter().enumerate();
    body.filter_map(|(at, statement)| link_of(arena, code, at, statement)).collect()
}

/// `export { a, b as c }`: like a link, but without a module.
pub(super) fn lists_of(code: &Code) -> Vec<Link> {
    let body = code.program().body.iter().enumerate();
    let lists = body.filter_map(|(at, statement)| match statement {
        Statement::ExportNamedDeclaration(it) => Some((at, it)),
        _ => None,
    });
    let to_link = |(at, it): (usize, &Box<ExportNamedDeclaration>)| {
        let place = range(code.statements[at]);
        Link {
            way: Way::Export,
            names: it.specifiers.iter().map(exported_name).collect(),
            module: String::new(),
            note: None,
            module_place: place.end..place.end,
            place,
            attributes: String::new(),
            is_type: it.export_kind.is_type(),
            is_star: false,
            is_special: false,
        }
    };
    lists.map(to_link).collect()
}

fn exported_name(name: &ExportSpecifier) -> Name {
    Name {
        taken: Taken::Name(name.local.name().to_string()),
        own: name.exported.name().to_string(),
        is_type: name.export_kind.is_type(),
        symbol: None,
        place: range(name.span),
    }
}

/// A comment that says something about the next line alone.
fn note_above(code: &Code, statement: usize) -> Option<Range<usize>> {
    const NOTES: [&str; 3] = ["@ts-expect-error", "@ts-ignore", "disable-next-line"];
    let text = code.text();
    let mut above = code.program().comments.iter().rev().map(|comment| range(comment.span));
    let place = above.find(|place| place.end <= statement)?;
    let between = &text[place.end..statement];
    let is_next = is_blank(between) && between.matches('\n').count() == 1;
    let is_note = NOTES.iter().any(|note| text[place.clone()].contains(note));
    (is_next && is_note && is_first_on_line(text, place.start)).then_some(place)
}

fn link_of(arena: &Allocator, code: &Code, at: usize, statement: &Statement) -> Option<Link> {
    let link =
        |way, kind: ImportOrExportKind, source: &StringLiteral, with: Option<&WithClause>| {
            let place = range(code.statements[at]);
            // With the word in front of the brackets, `with` or `assert`.
            let attributes = with.map(|with| {
                code.text()[source.span.end as usize..with.span.end as usize].to_owned()
            });
            Link {
                way,
                names: Vec::new(),
                module: string(arena, source.value).to_owned(),
                note: note_above(code, place.start),
                module_place: range(source.span),
                place,
                attributes: attributes.unwrap_or_default(),
                is_type: kind.is_type(),
                is_star: false,
                is_special: false,
            }
        };
    match statement {
        Statement::ImportDeclaration(it) => {
            let names = it.specifiers.iter().flatten().map(|name| match name {
                ImportDeclarationSpecifier::ImportSpecifier(it) => Name {
                    taken: Taken::Name(it.imported.name().to_string()),
                    own: it.local.name.to_string(),
                    is_type: it.import_kind.is_type(),
                    symbol: Some(it.local.symbol_id()),
                    place: range(it.span),
                },
                ImportDeclarationSpecifier::ImportDefaultSpecifier(it) => Name {
                    taken: Taken::Default,
                    own: it.local.name.to_string(),
                    is_type: false,
                    symbol: Some(it.local.symbol_id()),
                    place: range(it.span),
                },
                ImportDeclarationSpecifier::ImportNamespaceSpecifier(it) => Name {
                    taken: Taken::All,
                    own: it.local.name.to_string(),
                    is_type: false,
                    symbol: Some(it.local.symbol_id()),
                    place: range(it.span),
                },
            });
            Some(Link {
                names: names.collect(),
                is_special: it.phase.is_some(),
                ..link(Way::Import, it.import_kind, &it.source, it.with_clause.as_deref())
            })
        }
        Statement::ExportFromDeclaration(it) => Some(Link {
            names: it.specifiers.iter().map(exported_name).collect(),
            ..link(Way::Export, it.export_kind, &it.source, it.with_clause.as_deref())
        }),
        Statement::ExportAllDeclaration(it) => {
            let name = it.exported.as_ref().map(|name| Name {
                taken: Taken::All,
                own: name.name().to_string(),
                is_type: false,
                symbol: None,
                place: range(name.span()),
            });
            Some(Link {
                names: name.into_iter().collect(),
                is_star: true,
                ..link(Way::Export, it.export_kind, &it.source, it.with_clause.as_deref())
            })
        }
        _ => None,
    }
}

impl Name {
    fn is_named(&self) -> bool {
        matches!(self.taken, Taken::Name(_))
    }
}

impl Link {
    fn quote(&self, text: &str) -> char {
        text[self.module_place.start..].chars().next().unwrap_or('"')
    }

    /// The names as a wish for the same names of another module.
    pub(super) fn wanted(&self, name: &Name, module: &str) -> Wanted {
        Wanted {
            way: self.way,
            taken: name.taken.clone(),
            own: name.own.clone(),
            is_type: self.is_type || name.is_type,
            is_marked: !self.is_type,
            module: module.to_owned(),
            attributes: self.attributes.clone(),
            note: String::new(),
        }
    }

    /// The same for the moved code, which needs the comment above too.
    pub(super) fn carried(&self, name: &Name, module: &str, text: &str) -> Wanted {
        let note = self.note.clone().map(|place| text[place].to_owned());
        Wanted { note: note.unwrap_or_default(), ..self.wanted(name, module) }
    }

    pub(super) fn rename_module(&self, module: &str, text: &str, edits: &mut Edits) {
        let quote = &text[self.module_place.start..=self.module_place.start];
        edits.replace(self.module_place.clone(), format!("{quote}{module}{quote}"));
    }

    /// With the comment that belongs to it.
    pub(super) fn start(&self) -> usize {
        self.note.as_ref().map_or(self.place.start, |note| note.start)
    }

    /// `gone` are places in the list of names. The statement goes with its last one.
    pub(super) fn remove(&self, gone: &[usize], text: &str, edits: &mut Edits) {
        let stays = |at: &usize| !gone.contains(at);
        if !(0..self.names.len()).any(|at| stays(&at)) {
            edits.remove(whole_lines(text, self.start()..self.place.end));
            return;
        }
        let in_braces: Vec<usize> =
            (0..self.names.len()).filter(|at| self.names[*at].is_named()).collect();
        let first_stays = !self.names[0].is_named() && stays(&0);
        if let (Some(first), false) = (in_braces.first(), in_braces.iter().any(stays)) {
            // `import a, { b } from` becomes `import a from`.
            let end = self.names[in_braces[in_braces.len() - 1]].place.end;
            let close = end + text[end..].find('}').map_or(0, |at| at + 1);
            debug_assert!(first_stays && *first > 0, "something else stays");
            edits.remove(self.names[first - 1].place.end..close);
            return;
        }
        for at in gone.iter().filter(|at| !self.names[**at].is_named()) {
            let place = &self.names[*at].place;
            let next = place.end + text[place.end..].find(['{', '*']).unwrap_or(0);
            edits.remove(place.start..next);
        }
        let mut runs: Vec<Range<usize>> = Vec::new();
        for at in in_braces.iter().filter(|at| !stays(at)) {
            match runs.last_mut() {
                Some(run) if run.end == *at => run.end += 1,
                _ => runs.push(*at..at + 1),
            }
        }
        for run in runs {
            edits.remove(self.place_in_list(&run, text));
        }
    }

    fn place_in_list(&self, run: &Range<usize>, text: &str) -> Range<usize> {
        let (start, end) = (self.names[run.start].place.start, self.names[run.end - 1].place.end);
        let is_multiline = is_first_on_line(text, start);
        let after = &text[end..];
        let comma = after.find(|c| !js::is_space(c)).filter(|at| after[*at..].starts_with(','));
        let behind = end + comma.map_or(0, |at| at + 1);
        if is_multiline {
            let line = &text[behind..];
            let line = &line[..line.find('\n').map_or(line.len(), |end| end + 1)];
            let rest = js::trim(line);
            if rest.is_empty() || rest.starts_with("//") {
                return line_start(text, start)..behind + line.len();
            }
        }
        if run.end < self.names.len() {
            return start..self.names[run.end].place.start;
        }
        let before = &self.names[run.start - 1];
        let has_name_before =
            before.is_named() && is_blank_but_comma(&text[before.place.end..start]);
        if has_name_before { before.place.end..end } else { start..behind }
    }
}

impl Open<'_> {
    pub(super) fn is_left(&self) -> bool {
        self.gone.len() < self.link.names.len() || self.link.names.is_empty()
    }

    fn stays(&self) -> impl DoubleEndedIterator<Item = &Name> {
        let names = self.link.names.iter().enumerate();
        names.filter(|(at, _)| !self.gone.contains(at)).map(|(_, name)| name)
    }

    /// Whether `wanted` can come into this statement.
    pub(super) fn takes(&self, wanted: &Wanted) -> bool {
        let link = self.link;
        let is_simple = !link.is_star && !link.is_special && self.stays().next().is_some();
        let has = |taken: &Taken| link.names.iter().any(|name| name.taken == *taken);
        is_simple
            && link.way == wanted.way
            && link.module == wanted.module
            && link.attributes == wanted.attributes
            && (wanted.is_type || !link.is_type)
            && matches!(wanted.taken, Taken::Name(_))
            && !has(&Taken::All)
            && !(link.is_type && has(&Taken::Default))
    }

    fn extend(&self, wanted: &[&Wanted], text: &str, edits: &mut Edits) {
        let names: Vec<_> =
            wanted.iter().map(|one| one.text(self.link.is_type, self.link.quote(text))).collect();
        let Some(last) = self.stays().next_back() else { return };
        if !last.is_named() {
            edits.insert(last.place.end, format!(", {{ {} }}", names.join(", ")));
            return;
        }
        let start = last.place.start;
        let indent = &text[line_start(text, start)..start];
        let is_multiline = is_blank(indent) && !indent.is_empty();
        let between =
            if is_multiline { format!(",{}{indent}", line_end_of(text)) } else { ", ".to_owned() };
        edits.insert(last.place.end, format!("{between}{}", names.join(&between)));
    }
}

impl Wanted {
    /// `import type { a }`
    const fn has_type_statement(&self) -> bool {
        self.is_type && !self.is_marked
    }

    /// `is_in_types`: the statement says already that it is about types.
    fn text(&self, is_in_types: bool, quote: char) -> String {
        let word = if self.is_type && !is_in_types { "type " } else { "" };
        let own = spelled(&self.own, quote);
        match &self.taken {
            Taken::Default => own,
            Taken::All => format!("* as {own}"),
            Taken::Name(name) if *name == self.own => format!("{word}{own}"),
            Taken::Name(name) => format!("{word}{} as {own}", spelled(name, quote)),
        }
    }
}

/// `export { a as "a-b" }`: any text can be a name for others.
fn spelled(name: &str, quote: char) -> String {
    if is_identifier_name(name) {
        return name.to_owned();
    }
    let escaped = name.replace('\\', "\\\\").replace(quote, &format!("\\{quote}"));
    format!("{quote}{escaped}{quote}")
}

impl Style {
    pub(super) fn of(code: &Code, links: &[Link]) -> Option<Self> {
        let text = code.text();
        let link = links.first()?;
        let quote = text[link.module_place.start..].chars().next()?;
        let braces = links.iter().find_map(|link| text[link.place.clone()].split_once('{'));
        Some(Self {
            quote,
            has_semicolon: text[link.place.clone()].ends_with(';'),
            has_spaces: braces.is_none_or(|(_, inner)| inner.starts_with(js::is_space)),
            line_end: line_end_of(text),
            indent: indent_of(text),
            width: links
                .iter()
                .map(|link| &text[link.place.clone()])
                .filter(|statement| !statement.contains('\n'))
                .map(|statement| js::utf16_len(statement) as usize)
                .fold(USUAL_WIDTH, usize::max),
        })
    }

    /// For a file without an import: like the rest of its code.
    pub(super) fn of_text(text: &str) -> Self {
        let lines = || text.split('\n').map(js::trim_end);
        Self {
            quote: if text.matches('\'').count() > text.matches('"').count() { '\'' } else { '"' },
            has_semicolon: text.is_empty() || lines().any(|line| line.ends_with(';')),
            has_spaces: true,
            line_end: line_end_of(text),
            indent: indent_of(text),
            width: USUAL_WIDTH,
        }
    }

    pub(super) const fn with_line_end(self, line_end: &'static str) -> Self {
        Self { line_end, ..self }
    }

    /// For an answer.
    pub(super) const fn on_one_line(self) -> Self {
        Self { width: usize::MAX, ..self }
    }

    /// One statement for `wanted`, which are all of one way and one module.
    fn statement(self, wanted: &[&Wanted]) -> String {
        let Some(first) = wanted.first() else { return String::new() };
        let is_type = first.has_type_statement();
        let word = match first.way {
            Way::Import => "import",
            Way::Export => "export",
        };
        let kind = if is_type { " type" } else { "" };
        let (named, others): (Vec<_>, Vec<_>) = wanted
            .iter()
            .copied()
            .partition(|wanted: &&Wanted| matches!(wanted.taken, Taken::Name(_)));
        let others: Vec<String> =
            others.iter().map(|wanted| wanted.text(is_type, self.quote)).collect();
        let named: Vec<String> =
            named.iter().map(|wanted| wanted.text(is_type, self.quote)).collect();
        let (quote, end) = (self.quote, if self.has_semicolon { ";" } else { "" });
        let Wanted { module, attributes, note, .. } = first;
        let note = if note.is_empty() { String::new() } else { format!("{note}{}", self.line_end) };
        let with_list = |list: String| {
            let names =
                [&others[..], &[list][..usize::from(!named.is_empty())]].concat().join(", ");
            format!("{word}{kind} {names} from {quote}{module}{quote}{attributes}{end}")
        };
        let space = if self.has_spaces { " " } else { "" };
        let line = with_list(format!("{{{space}{}{space}}}", named.join(", ")));
        if named.len() < 2 || js::utf16_len(&line) as usize <= self.width {
            return format!("{note}{line}");
        }
        let (c, times) = self.indent;
        let (indent, line_end) = (c.to_string().repeat(times), self.line_end);
        let lines: String = named.iter().flat_map(|name| [&*indent, name, ",", line_end]).collect();
        format!("{note}{}", with_list(format!("{{{line_end}{lines}}}")))
    }

    /// `export { a as b };`
    pub(super) fn own_exports(self, wanted: &[Wanted]) -> String {
        let space = if self.has_spaces { " " } else { "" };
        let end = if self.has_semicolon { ";" } else { "" };
        let names: Vec<String> = wanted.iter().map(|one| one.text(false, self.quote)).collect();
        format!("export {{{space}{}{space}}}{end}", names.join(", "))
    }

    /// The statements for all of them, in the order of `wanted`.
    pub(super) fn statements(self, wanted: &[Wanted]) -> Vec<String> {
        let mut groups: Vec<Vec<&Wanted>> = Vec::new();
        for one in wanted {
            let fits = |group: &&mut Vec<&Wanted>| {
                let first = group[0];
                first.way == one.way
                    && first.module == one.module
                    && first.attributes == one.attributes
                    && first.note == one.note
                    && first.has_type_statement() == one.has_type_statement()
                    && can_share(group, one)
            };
            match groups.iter_mut().find(fits) {
                Some(group) => group.push(one),
                None => groups.push(vec![one]),
            }
        }
        groups.iter().map(|group| self.statement(group)).collect()
    }
}

/// `import a, * as b` and `import a, { b }` are possible, but not all three, and
/// a statement for types has either a default or names.
fn can_share(group: &[&Wanted], one: &Wanted) -> bool {
    let has = |taken: fn(&Taken) -> bool| group.iter().any(|wanted| taken(&wanted.taken));
    let has_names = has(|taken| matches!(taken, Taken::Name(_)));
    let has_default = has(|taken| *taken == Taken::Default);
    let has_all = has(|taken| *taken == Taken::All);
    let is_type = one.has_type_statement();
    match one.taken {
        Taken::Name(_) => !(has_all || has_default && is_type),
        Taken::Default => !(has_default || is_type && (has_names || has_all)),
        Taken::All => false,
    }
}

/// Brings names into statements that are there, as far as they fit. Gives those
/// that need a statement of their own.
pub(super) fn extend(
    links: &[Open],
    wanted: Vec<Wanted>,
    text: &str,
    edits: &mut Edits,
) -> Vec<Wanted> {
    let mut left = Vec::new();
    let mut taken: Vec<(usize, Vec<Wanted>)> = Vec::new();
    for one in wanted {
        let fitting = || links.iter().enumerate().filter(|(_, open)| open.takes(&one));
        let same_kind = fitting().find(|(_, open)| open.link.is_type == one.has_type_statement());
        match same_kind.or_else(|| fitting().next()).map(|(at, _)| at) {
            Some(at) => match taken.iter_mut().find(|(own, _)| *own == at) {
                Some((_, all)) => all.push(one),
                None => taken.push((at, vec![one])),
            },
            None => left.push(one),
        }
    }
    for (at, wanted) in taken {
        links[at].extend(&wanted.iter().collect::<Vec<_>>(), text, edits);
    }
    left
}

/// New statements behind this one, with its indentation.
pub(super) fn insert_behind(link: &Link, statements: &[String], text: &str, edits: &mut Edits) {
    let line = &text[link.place.end..];
    let line = &line[..line.find('\n').unwrap_or(line.len())];
    let end = link.place.end + js::trim_end(line).len();
    let start = line_start(text, link.place.start);
    let indent = &text[start..link.place.start];
    let indent = if is_blank(indent) { indent } else { "" };
    let line_end = line_end_of(text);
    let between = format!("{line_end}{indent}");
    let added = statements.join(line_end).replace(line_end, &between);
    edits.insert(end, format!("{between}{added}"));
}

/// Of the first line that has one.
fn indent_of(text: &str) -> (char, usize) {
    let mut lines = text.split('\n').filter(|line| !is_blank(line));
    let first =
        lines.find(|line| line.starts_with([' ', '\t']) && !js::trim(line).starts_with('*'));
    first.map_or((' ', 2), |line| {
        if line.starts_with('\t') {
            ('\t', 1)
        } else {
            (' ', line.len() - line.trim_start_matches(' ').len())
        }
    })
}

pub(super) fn line_end_of(text: &str) -> &'static str {
    if text.contains("\r\n") { "\r\n" } else { "\n" }
}

fn is_blank_but_comma(text: &str) -> bool {
    text.chars().all(|c| js::is_space(c) || c == ',')
}
