//! What to look for in a line: texts, or regular expressions of JavaScript.

mod machine;
mod node;
mod read;
#[cfg(test)]
mod tests;

use std::ops::Range;

use codemap_project::Refusal;
use memchr::memchr_iter;
use regex_automata::{Input, meta};

use machine::Machine;
pub(crate) use machine::{Clock, TooSlow};
use node::{Node, one_of};

use super::Request;

/// A letter, a number or `_`, in any script.
const WORD: &str = r"[\p{L}\p{M}\p{N}_]";

#[derive(Debug)]
pub(crate) struct Pattern {
    /// Finds every line that may match.
    lines: meta::Regex,
    /// Each line that it finds does match.
    is_exact: bool,
    parts: Vec<Part>,
    pub(crate) is_beyond_ascii: bool,
}

#[derive(Debug)]
enum Part {
    /// It never goes back, so its time grows with the text and no faster.
    Simple(meta::Regex),
    Machine(Machine),
}

/// A line that matches.
pub(crate) struct Match<'t> {
    /// Counts from 0.
    pub(crate) index: usize,
    /// Without its line break.
    pub(crate) line: &'t str,
    pub(crate) place: Range<usize>,
}

impl Pattern {
    pub(crate) fn new(request: &Request) -> Result<Self, Refusal> {
        let nodes: Vec<Node> =
            request.texts.iter().map(|text| read(text, request)).collect::<Result<_, _>>()?;
        let too_large = || not_valid(&request.texts.join(" "), "too large");
        let is_beyond_ascii = request.texts.iter().any(|text| {
            !text.is_ascii()
                || (request.regex
                    && [r"\p", r"\P", r"\u", r"\x"].iter().any(|one| text.contains(one)))
        });
        Ok(Self {
            lines: Node::in_file(&nodes).ok_or_else(too_large)?,
            is_exact: !request.regex && !request.whole_word,
            is_beyond_ascii,
            parts: nodes
                .iter()
                .map(|node| {
                    if node.is_simple() {
                        node.in_line().map(Part::Simple).ok_or_else(too_large)
                    } else {
                        Ok(Part::Machine(Machine::new(node)))
                    }
                })
                .collect::<Result<_, _>>()?,
        })
    }

    /// The match that starts first. Of two at the same place, that of the first text.
    fn find(&self, line: &str, clock: &Clock) -> Result<Option<Range<usize>>, TooSlow> {
        let mut first: Option<Range<usize>> = None;
        for part in &self.parts {
            let found = match part {
                Part::Simple(regex) => regex.find(line).map(|found| found.range()),
                Part::Machine(machine) => machine.find(line, clock)?.map(|(start, end)| start..end),
            };
            if let Some(found) = found
                && first.as_ref().is_none_or(|first| found.start < first.start)
            {
                first = Some(found);
            }
        }
        Ok(first)
    }

    /// `text` has no byte order mark.
    pub(crate) fn count_lines(&self, text: &str, clock: &Clock) -> Result<usize, TooSlow> {
        let mut count = 0;
        for line in self.maybe(text) {
            clock.look()?;
            if self.is_exact || self.find(&text[line], clock)?.is_some() {
                count += 1;
            }
        }
        Ok(count)
    }

    pub(crate) fn matches<'t>(
        &self,
        text: &'t str,
        clock: &Clock,
    ) -> Result<Vec<Match<'t>>, TooSlow> {
        let mut found = Vec::new();
        let (mut index, mut counted) = (0, 0);
        for line in self.maybe(text) {
            clock.look()?;
            index += memchr_iter(b'\n', &text.as_bytes()[counted..line.start]).count();
            counted = line.start;
            let line = &text[line];
            if let Some(place) = self.find(line, clock)? {
                found.push(Match { index, line, place });
            }
        }
        Ok(found)
    }

    /// The places of the lines that may match, without their line breaks.
    fn maybe<'t>(&'t self, text: &'t str) -> impl Iterator<Item = Range<usize>> + 't {
        let mut next = Some(0);
        std::iter::from_fn(move || {
            let from = next?;
            let found = self.lines.find(Input::new(text).span(from..text.len()))?.start();
            let start = text[..found].rfind('\n').map_or(0, |line_break| line_break + 1);
            // Behind the last line break is no line.
            if start == text.len() {
                return None;
            }
            let end = text[found..].find('\n').map(|length| found + length);
            next = end.map(|line_break| line_break + 1);
            let end = end.unwrap_or(text.len());
            let line = &text[start..end];
            Some(start..start + line.strip_suffix('\r').unwrap_or(line).len())
        })
    }
}

fn read(text: &str, request: &Request) -> Result<Node, Refusal> {
    if text.is_empty() {
        return Err(Refusal("An empty text is on every line.".to_owned()));
    }
    if text.contains(['\r', '\n']) {
        let reason = "Search goes line by line: a text can't have line breaks.";
        return Err(Refusal(reason.to_owned()));
    }
    let node = if request.regex {
        read::read(text, request.ignore_case).map_err(|reason| not_valid(text, &reason))?
    } else {
        fixed(text, request.ignore_case)
    };
    if !request.whole_word {
        return Ok(node);
    }
    let no_word = |is_behind| {
        let word = read::read(WORD, false).expect("a valid expression");
        Node::Look { is_behind, is_negative: true, node: Box::new(word) }
    };
    Ok(Node::Sequence(vec![no_word(true), node, no_word(false)]))
}

fn fixed(text: &str, any_case: bool) -> Node {
    let characters = text.chars().map(|c| {
        let mut class = one_of(&[(c, c)]);
        if any_case {
            class.case_fold_simple();
        }
        Node::Class(class)
    });
    Node::Sequence(characters.collect())
}

fn not_valid(text: &str, reason: &str) -> Refusal {
    Refusal(format!("Not a valid regular expression: {text} ({reason})"))
}
