//! The code of a declaration in its file, to tell what differs.

use std::cell::OnceCell;
use std::fs;
use std::io;
use std::ops::Range;
use std::path::Path;
use std::rc::Rc;
use std::sync::LazyLock;

use codemap_js::{Outline, outline};
use codemap_text::{has_go_ending, has_python_ending, js};
use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};

use super::declarations::Declaration;

/// The files of one side, each read and parsed once.
pub(crate) struct Sources<'a> {
    root: &'a Path,
    known: FxHashMap<String, Rc<Source>>,
}

pub(crate) struct Source {
    path: String,
    /// With `\n` at the end of each line.
    text: String,
    /// Where each line begins, and where the last one ends.
    lines: Vec<usize>,
    parsed: OnceCell<Parsed>,
}

#[derive(Default)]
struct Parsed {
    /// Without comments, and without spaces at the end.
    code_lines: Vec<String>,
    /// Without comments. Every place in it is a place in the text.
    code: String,
    function_bodies: Vec<Range<usize>>,
    class_bodies: Vec<Range<usize>>,
    class_names: Vec<Range<usize>>,
    constructors: Vec<Range<usize>>,
}

impl<'a> Sources<'a> {
    pub(crate) fn new(root: &'a Path) -> Self {
        Self { root, known: FxHashMap::default() }
    }

    pub(crate) fn read(&mut self, path: &str) -> io::Result<Rc<Source>> {
        if let Some(source) = self.known.get(path) {
            return Ok(Rc::clone(source));
        }
        let bytes = fs::read(self.root.join(path))
            .map_err(|error| io::Error::new(error.kind(), format!("{path}: {error}")))?;
        let source = Rc::new(Source::new(path, &String::from_utf8_lossy(&bytes)));
        self.known.insert(path.to_owned(), Rc::clone(&source));
        Ok(source)
    }
}

impl Source {
    fn new(path: &str, text: &str) -> Self {
        let text = text.replace("\r\n", "\n");
        let ends = text.match_indices('\n').map(|(end, _)| end + 1);
        let lines = std::iter::once(0).chain(ends).chain([text.len() + 1]).collect();
        Self { path: path.to_owned(), lines, text, parsed: OnceCell::new() }
    }

    /// Lines count from 1.
    fn line(&self, number: i64) -> Option<&str> {
        let line = usize::try_from(number).ok()?.checked_sub(1)?;
        let (start, next) = (*self.lines.get(line)?, *self.lines.get(line + 1)?);
        self.text.get(start..next - 1)
    }

    /// Where these lines are in the text.
    fn place(&self, (first, last): (i64, i64)) -> Range<usize> {
        let start_of = |line: i64| {
            let line = usize::try_from(line).unwrap_or(0).min(self.lines.len() - 1);
            self.lines[line].min(self.text.len())
        };
        start_of(first - 1)..start_of(last)
    }

    fn parsed(&self) -> &Parsed {
        self.parsed.get_or_init(|| {
            if has_go_ending(&self.path) {
                let codemap_go::Parts { comments, function_bodies, code_lines } =
                    codemap_go::parts(&self.text);
                return Parsed {
                    code_lines,
                    code: blank(&self.text, &comments),
                    function_bodies,
                    ..Parsed::default()
                };
            }
            let outline = outline_of(&self.text, &self.path);
            let code_lines = self.without_comments(&outline.comments);
            Parsed {
                code_lines,
                code: blank(&self.text, &outline.comments),
                function_bodies: outline.function_bodies,
                class_bodies: outline.class_bodies,
                class_names: outline.class_names,
                constructors: outline.constructors,
            }
        })
    }

    fn without_comments(&self, comments: &[Range<usize>]) -> Vec<String> {
        let mut code = String::with_capacity(self.text.len());
        let mut end = 0;
        for comment in comments {
            code.push_str(&self.text[end..comment.start]);
            code.extend(self.text[comment.clone()].matches('\n'));
            end = comment.end;
        }
        code.push_str(&self.text[end..]);
        code.split('\n').map(|line| js::trim_end(line).to_owned()).collect()
    }
}

/// In Python, `__init__` is a method like the others.
fn outline_of(text: &str, path: &str) -> Outline {
    if !has_python_ending(path) {
        return outline(text, path);
    }
    let codemap_python::Parts { comments, function_bodies, class_bodies, class_names } =
        codemap_python::parts(text);
    Outline { comments, function_bodies, class_bodies, class_names, constructors: Vec::new() }
}

/// Spaces instead of the comments, byte for byte.
fn blank(text: &str, comments: &[Range<usize>]) -> String {
    let mut code = String::with_capacity(text.len());
    let mut end = 0;
    for comment in comments {
        code.push_str(&text[end..comment.start]);
        code.extend(std::iter::repeat_n(' ', comment.len()));
        end = comment.end;
    }
    code.push_str(&text[end..]);
    code
}

impl Declaration {
    /// Its lines that aren't empty.
    pub(crate) fn code<'s>(&self, source: &'s Source) -> Vec<&'s str> {
        self.lines_of(&FxHashSet::default(), |line| source.line(line))
    }

    /// Without its members, which are compared on their own.
    fn own_code<'s>(&self, source: &'s Source) -> Vec<&'s str> {
        self.lines_of(&self.lines_of_members(), |line| source.line(line))
    }

    fn own_code_without_comments<'s>(&self, source: &'s Source) -> Vec<&'s str> {
        let lines = &source.parsed().code_lines;
        self.lines_of(&self.lines_of_members(), |line| {
            let line = usize::try_from(line).ok()?.checked_sub(1)?;
            lines.get(line).map(String::as_str)
        })
    }

    fn lines_of_members(&self) -> FxHashSet<i64> {
        let ranges = self.members.iter().flat_map(|member| &member.ranges);
        ranges.flat_map(|(first, last)| *first..=*last).collect()
    }

    fn lines_of<'s>(
        &self,
        left_out: &FxHashSet<i64>,
        line_at: impl Fn(i64) -> Option<&'s str>,
    ) -> Vec<&'s str> {
        self.ranges
            .iter()
            .flat_map(|(first, last)| *first..=*last)
            .filter(|line| !left_out.contains(line))
            .filter_map(line_at)
            .filter(|line| !js::trim(line).is_empty())
            .collect()
    }

    /// Everything but the body, without spaces. For a class, its first line and
    /// its constructors.
    pub(crate) fn signature(&self, source: &Source) -> String {
        static EXPORT: LazyLock<Regex> =
            LazyLock::new(|| Regex::new("^export(?:default)?").expect("a valid pattern"));
        static LAST_COMMA: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r",([)>\]}])").expect("a valid pattern"));
        let parsed = source.parsed();
        let code = &parsed.code;
        let is_class = self.is_class();
        let mut parts = Vec::new();
        for range in &self.ranges {
            let place = source.place(*range);
            let inside = |all: &[Range<usize>]| -> Vec<Range<usize>> {
                all.iter()
                    .filter(|one| one.start >= place.start && one.end <= place.end)
                    .cloned()
                    .collect()
            };
            let bodies =
                inside(if is_class { &parsed.class_bodies } else { &parsed.function_bodies });
            let longest = bodies.iter().map(Range::len).max();
            let body = bodies.iter().find(|body| Some(body.len()) == longest);
            let end = body.map_or(place.end, |body| body.start);
            let name = if is_class { inside(&parsed.class_names).into_iter().next() } else { None };
            // The name of a class doesn't count, because it can be renamed.
            let name = name.unwrap_or(place.start..place.start);
            let rest = code.get(name.end..end).unwrap_or_default();
            parts.push(format!("{}{rest}", &code[place.start..name.start]));
            if is_class {
                let constructors = inside(&parsed.constructors);
                parts.extend(constructors.into_iter().map(|one| code[one].to_owned()));
            }
        }
        let text: String = parts.join(";").chars().filter(|c| !js::is_space(*c)).collect();
        LAST_COMMA.replace_all(&EXPORT.replace(&text, ""), "$1").into_owned()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Difference {
    Nothing,
    OnlyComments,
    Code,
}

pub(crate) fn compare(
    old: &Declaration,
    old_source: &Source,
    now: &Declaration,
    source: &Source,
) -> Difference {
    if old.own_code(old_source) == now.own_code(source) {
        Difference::Nothing
    } else if old.own_code_without_comments(old_source) == now.own_code_without_comments(source) {
        // `gofmt` lines up what stands below each other.
        let words = |code: Vec<&str>| -> Vec<String> {
            code.iter().map(|line| line.split_ascii_whitespace().collect()).collect()
        };
        let is_spacing = has_go_ending(&source.path)
            && words(old.own_code(old_source)) == words(now.own_code(source));
        if is_spacing { Difference::Nothing } else { Difference::OnlyComments }
    } else {
        Difference::Code
    }
}
