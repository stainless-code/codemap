//! Matches what needs to go back in the text: `(?<!a)`, `\1`, `\B`. It does what
//! the specification of JavaScript says, and stops when the time is up.

use std::cell::Cell;
use std::ops::Range;
use std::time::{Duration, Instant};

use codemap_text::js;
use regex_syntax::hir::{ClassUnicode, ClassUnicodeRange};

use super::node::{Node, one_of};

/// The time for a file is up.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct TooSlow;

/// How long matching one file may take.
#[derive(Debug)]
pub(crate) struct Clock {
    until: Instant,
    /// Steps until the next look.
    left: Cell<usize>,
}

const TIME_FOR_A_FILE: Duration = Duration::from_secs(1);
const STEPS_BETWEEN_LOOKS: usize = 4096;

impl Clock {
    pub(crate) fn start() -> Self {
        Self { until: Instant::now() + TIME_FOR_A_FILE, left: Cell::new(STEPS_BETWEEN_LOOKS) }
    }

    fn spend(&self, steps: usize) -> Result<(), TooSlow> {
        if let Some(left) = self.left.get().checked_sub(steps) {
            self.left.set(left);
            return Ok(());
        }
        self.left.set(STEPS_BETWEEN_LOOKS);
        self.look()
    }

    pub(crate) fn look(&self) -> Result<(), TooSlow> {
        if Instant::now() < self.until { Ok(()) } else { Err(TooSlow) }
    }
}

#[derive(Debug)]
enum Step {
    /// `min` to `max` characters of a class.
    Many {
        class: Characters,
        min: u32,
        max: u32,
        is_greedy: bool,
        is_backward: bool,
    },
    Start,
    End,
    Boundary {
        is_inside: bool,
        any_case: bool,
    },
    /// Goes on, and tries the other place if that fails.
    Fork(usize),
    Jump(usize),
    OpenGroup(usize),
    CloseGroup {
        group: usize,
        is_backward: bool,
    },
    Same {
        groups: Vec<usize>,
        any_case: bool,
        is_backward: bool,
    },
    /// The steps up to `Found` look around.
    Look {
        is_negative: bool,
        behind: usize,
    },
    StartLoop(usize),
    /// Decides between another round, which is the next step, and the end.
    Loop {
        place: usize,
        min: u32,
        max: u32,
        is_greedy: bool,
        behind: usize,
    },
    StartRound {
        place: usize,
        /// They forget what they had in the last round.
        groups: (usize, usize),
    },
    EndRound {
        place: usize,
        min: u32,
        start: usize,
    },
    Found,
}

/// A class that is fast to ask.
#[derive(Debug)]
struct Characters {
    /// A bit for each one.
    ascii: u128,
    all: ClassUnicode,
}

impl Characters {
    fn new(class: &ClassUnicode) -> Self {
        let is_in = |byte: &u8| has(class, char::from(*byte));
        let ascii = (0..128_u8).filter(is_in).fold(0, |bits, byte| bits | 1 << byte);
        Self { ascii, all: class.clone() }
    }

    fn has(&self, c: char) -> bool {
        match u8::try_from(c) {
            Ok(byte) if byte.is_ascii() => self.has_ascii(byte),
            _ => has(&self.all, c),
        }
    }

    const fn has_ascii(&self, byte: u8) -> bool {
        byte.is_ascii() && self.ascii >> byte & 1 == 1
    }
}

/// So many characters are taken between two looks at the clock.
const PIECE: u32 = 4096;

const NOWHERE: usize = usize::MAX;

/// For each group: where it started, and where the text of the last full match
/// starts and ends.
const PLACES_OF_GROUP: usize = 3;
/// For each loop: how many rounds began, and where the last one did.
const PLACES_OF_LOOP: usize = 2;

#[derive(Debug)]
pub(super) struct Machine {
    steps: Vec<Step>,
    places: usize,
}

impl Machine {
    pub(super) fn new(node: &Node) -> Self {
        let mut machine = Self { steps: Vec::new(), places: groups_in(node).1 * PLACES_OF_GROUP };
        machine.add(node, false);
        machine.steps.push(Step::Found);
        machine
    }

    fn add(&mut self, node: &Node, is_backward: bool) {
        match node {
            Node::Class(class) => self.steps.push(Step::Many {
                class: Characters::new(class),
                min: 1,
                max: 1,
                is_greedy: true,
                is_backward,
            }),
            Node::Start => self.steps.push(Step::Start),
            Node::End => self.steps.push(Step::End),
            &Node::Boundary { is_inside, any_case } => {
                self.steps.push(Step::Boundary { is_inside, any_case });
            }
            Node::Look { is_behind, is_negative, node } => {
                let look = self.steps.len();
                self.steps.push(Step::Look { is_negative: *is_negative, behind: 0 });
                self.add(node, *is_behind);
                self.steps.push(Step::Found);
                let end = self.steps.len();
                if let Step::Look { behind, .. } = &mut self.steps[look] {
                    *behind = end;
                }
            }
            Node::Repeat { node, min, max, is_greedy } => {
                let max = max.unwrap_or(u32::MAX);
                self.add_repeat(node, *min, max, *is_greedy, is_backward);
            }
            Node::Group { number, node } => {
                self.steps.push(Step::OpenGroup(*number));
                self.add(node, is_backward);
                self.steps.push(Step::CloseGroup { group: *number, is_backward });
            }
            Node::Same { groups, any_case } => {
                let (groups, any_case) = (groups.clone(), *any_case);
                self.steps.push(Step::Same { groups, any_case, is_backward });
            }
            Node::Sequence(nodes) if is_backward => {
                nodes.iter().rev().for_each(|node| self.add(node, true));
            }
            Node::Sequence(nodes) => nodes.iter().for_each(|node| self.add(node, false)),
            Node::Choice(nodes) => self.add_choice(nodes, is_backward),
        }
    }

    fn add_choice(&mut self, nodes: &[Node], is_backward: bool) {
        let mut ends = Vec::new();
        for (index, node) in nodes.iter().enumerate() {
            let fork = self.steps.len();
            let is_last = index + 1 == nodes.len();
            if !is_last {
                self.steps.push(Step::Fork(0));
            }
            self.add(node, is_backward);
            if !is_last {
                ends.push(self.steps.len());
                self.steps.push(Step::Jump(0));
                self.steps[fork] = Step::Fork(self.steps.len());
            }
        }
        for end in ends {
            self.steps[end] = Step::Jump(self.steps.len());
        }
    }

    fn add_repeat(&mut self, node: &Node, min: u32, max: u32, is_greedy: bool, is_backward: bool) {
        if let Node::Class(class) = node {
            let class = Characters::new(class);
            self.steps.push(Step::Many { class, min, max, is_greedy, is_backward });
            return;
        }
        let place = self.places;
        self.places += PLACES_OF_LOOP;
        self.steps.push(Step::StartLoop(place));
        let start = self.steps.len();
        self.steps.push(Step::Loop { place, min, max, is_greedy, behind: 0 });
        self.steps.push(Step::StartRound { place, groups: groups_in(node) });
        self.add(node, is_backward);
        self.steps.push(Step::EndRound { place, min, start });
        let end = self.steps.len();
        if let Step::Loop { behind, .. } = &mut self.steps[start] {
            *behind = end;
        }
    }

    /// The first match in a line.
    pub(super) fn find(
        &self,
        line: &str,
        clock: &Clock,
    ) -> Result<Option<(usize, usize)>, TooSlow> {
        let mut run = Run {
            steps: &self.steps,
            line,
            clock,
            places: Vec::new(),
            undo: Vec::new(),
            known: Vec::new(),
        };
        for (start, _) in line.char_indices().chain([(line.len(), ' ')]) {
            clock.spend(1)?;
            run.undo.clear();
            run.places.clear();
            run.places.resize(self.places, NOWHERE);
            if let Some(end) = run.from(0, start)? {
                return Ok(Some((start, end)));
            }
        }
        Ok(None)
    }
}

/// The numbers of the groups inside, as `first..behind the last`. They are in
/// one piece, because groups are numbered in the order of the text.
fn groups_in(node: &Node) -> (usize, usize) {
    match node {
        Node::Group { number, node } => (*number, groups_in(node).1.max(number + 1)),
        Node::Look { node, .. } | Node::Repeat { node, .. } => groups_in(node),
        Node::Sequence(nodes) | Node::Choice(nodes) => {
            nodes.iter().map(groups_in).fold((0, 0), |all, one| match (all, one) {
                ((_, 0), one) => one,
                (all, (_, 0)) => all,
                (all, one) => (all.0, one.1),
            })
        }
        _ => (0, 0),
    }
}

/// What to do when the way that was taken fails.
#[derive(Clone, Copy)]
enum Undo {
    Try {
        step: usize,
        at: usize,
    },
    Place {
        place: usize,
        was: usize,
    },
    /// Gives back one character, down to `least`.
    Fewer {
        step: usize,
        least: usize,
        at: usize,
    },
    /// Takes one more.
    More {
        step: usize,
        at: usize,
        left: u32,
    },
}

/// 100 MB for one line. Such an expression takes too long as well.
const MOST_UNDO: usize = 4 << 20;

/// What a step without a limit, such as `.*`, found out about the line. Each
/// start of `e(?!.*;)` would ask the same again, all the way to the end.
#[derive(Clone, Debug, Default)]
struct Known {
    /// Entered anywhere in here, it ends at the end.
    run: Range<usize>,
    /// The last way back: from the end to where the next step had a chance, or
    /// as far as it looked.
    back: Range<usize>,
    has_chance: bool,
}

struct Run<'a> {
    steps: &'a [Step],
    line: &'a str,
    clock: &'a Clock,
    places: Vec<usize>,
    undo: Vec<Undo>,
    /// One for each step, as soon as there is something to know.
    known: Vec<Known>,
}

impl Run<'_> {
    /// Where the match ends that begins at this step.
    fn from(&mut self, step: usize, at: usize) -> Result<Option<usize>, TooSlow> {
        let base = self.undo.len();
        let mut next = Some((step, at));
        loop {
            self.clock.spend(1)?;
            if self.undo.len() > MOST_UNDO {
                return Err(TooSlow);
            }
            let next_place = match next {
                Some(place) => Some(place),
                None => self.go_back(base)?,
            };
            let Some((step, at)) = next_place else { return Ok(None) };
            if matches!(self.steps[step], Step::Found) {
                return Ok(Some(at));
            }
            next = self.take(step, at)?;
        }
    }

    /// The next step and place. Nothing if this way fails.
    fn take(&mut self, step: usize, at: usize) -> Result<Option<(usize, usize)>, TooSlow> {
        let steps = self.steps;
        let go_on = |is_right: bool| is_right.then_some((step + 1, at));
        Ok(match &steps[step] {
            Step::Many { .. } => self.take_many(step, at)?,
            Step::Start => go_on(at == 0),
            Step::End => go_on(at == self.line.len()),
            Step::Boundary { is_inside, any_case } => {
                let is_word = |is_backward| {
                    self.character(at, is_backward).is_some_and(|c| {
                        u8::try_from(c).is_ok_and(js::is_word)
                            || *any_case && matches!(c, '\u{17f}' | '\u{212a}')
                    })
                };
                go_on((is_word(true) == is_word(false)) == *is_inside)
            }
            Step::Fork(other) => {
                self.undo.push(Undo::Try { step: *other, at });
                go_on(true)
            }
            Step::Jump(to) => Some((*to, at)),
            Step::OpenGroup(group) => {
                self.set(group * PLACES_OF_GROUP, at);
                go_on(true)
            }
            Step::CloseGroup { group, is_backward } => {
                let place = group * PLACES_OF_GROUP;
                let opened = self.places[place];
                let (start, end) = if *is_backward { (at, opened) } else { (opened, at) };
                self.set(place + 1, start);
                self.set(place + 2, end);
                go_on(true)
            }
            Step::Same { groups, any_case, is_backward } => {
                self.skip_same(groups, *any_case, *is_backward, at).map(|at| (step + 1, at))
            }
            Step::Look { is_negative, behind } => {
                let base = self.undo.len();
                let is_there = self.from(step + 1, at)?.is_some();
                if is_there && !is_negative {
                    // Its groups keep their text, but it isn't tried again.
                    let kept = self.undo.split_off(base);
                    let places = kept.into_iter().filter(|one| matches!(one, Undo::Place { .. }));
                    self.undo.extend(places);
                } else {
                    self.forget(base);
                }
                (is_there != *is_negative).then_some((*behind, at))
            }
            Step::StartLoop(place) => {
                self.set(*place, 0);
                go_on(true)
            }
            Step::Loop { place, min, max, is_greedy, behind } => {
                let rounds = self.places[*place];
                if rounds < *min as usize {
                    go_on(true)
                } else if rounds >= *max as usize && *max != u32::MAX {
                    Some((*behind, at))
                } else if *is_greedy {
                    self.undo.push(Undo::Try { step: *behind, at });
                    go_on(true)
                } else {
                    self.undo.push(Undo::Try { step: step + 1, at });
                    Some((*behind, at))
                }
            }
            Step::StartRound { place, groups } => {
                self.set(*place, self.places[*place] + 1);
                self.set(place + 1, at);
                for place in groups.0 * PLACES_OF_GROUP..groups.1 * PLACES_OF_GROUP {
                    self.set(place, NOWHERE);
                }
                go_on(true)
            }
            Step::EndRound { place, min, start } => {
                let is_empty = self.places[place + 1] == at;
                let is_needed = self.places[*place] <= *min as usize;
                (is_needed || !is_empty).then_some((*start, at))
            }
            Step::Found => None,
        })
    }

    fn set(&mut self, place: usize, value: usize) {
        let was = self.places[place];
        if was != value {
            self.undo.push(Undo::Place { place, was });
            self.places[place] = value;
        }
    }

    /// To the last choice that isn't settled yet.
    fn go_back(&mut self, base: usize) -> Result<Option<(usize, usize)>, TooSlow> {
        while self.undo.len() > base {
            let Some(undo) = self.undo.pop() else { break };
            match undo {
                Undo::Try { step, at } => return Ok(Some((step, at))),
                Undo::Place { place, was } => self.places[place] = was,
                Undo::Fewer { step, least, at } => {
                    let Some(at) = self.give_back(step, least, at)? else { continue };
                    if at != least {
                        self.undo.push(Undo::Fewer { step, least, at });
                    }
                    return Ok(Some((step + 1, at)));
                }
                Undo::More { step, at, left } => {
                    let Step::Many { class, is_backward, .. } = &self.steps[step] else { continue };
                    let Some(at) = self.skip(class, at, *is_backward) else { continue };
                    if left > 1 {
                        self.undo.push(Undo::More { step, at, left: left - 1 });
                    }
                    return Ok(Some((step + 1, at)));
                }
            }
        }
        Ok(None)
    }

    /// At least one character less, and as many as the next step needs to have a
    /// chance. Nothing if it has none.
    fn give_back(
        &mut self,
        step: usize,
        least: usize,
        at: usize,
    ) -> Result<Option<usize>, TooSlow> {
        let run = self.known.get(step).map(|known| &known.run);
        let is_known_run = run.is_some_and(|run| !run.is_empty() && run.end == at);
        // Only this step asks for nothing but the next character.
        if !is_known_run || !matches!(self.steps[step + 1], Step::Many { .. }) {
            return self.look_back(step, least, at);
        }
        let Known { back, has_chance, .. } = &self.known[step];
        let (back, mut has_chance) = (back.clone(), *has_chance);
        let mut start = back.start;
        if back.end != at || !has_chance && least < start {
            let from = if back.end == at { start } else { at };
            let found = self.look_back(step, least, from)?;
            has_chance = found.is_some();
            start = found.unwrap_or(least);
            self.known[step].back = start..at;
            self.known[step].has_chance = has_chance;
        }
        Ok((has_chance && start >= least).then_some(start))
    }

    fn look_back(
        &self,
        step: usize,
        least: usize,
        mut at: usize,
    ) -> Result<Option<usize>, TooSlow> {
        let is_backward = matches!(self.steps[step], Step::Many { is_backward: true, .. });
        while at != least {
            let Some(before) = self.skip_one(at, !is_backward) else { break };
            at = before;
            self.clock.spend(1)?;
            if self.may_go_on(step + 1, at, is_backward) {
                return Ok(Some(at));
            }
        }
        Ok(None)
    }

    /// A quick look at the next character.
    fn may_go_on(&self, step: usize, at: usize, is_backward: bool) -> bool {
        match &self.steps[step] {
            Step::Many { class, min: 1.., is_backward: way, .. } if *way == is_backward => {
                self.skip(class, at, is_backward).is_some()
            }
            Step::Same { groups, any_case: false, is_backward: false } if !is_backward => {
                let wanted = self.text_of(groups).as_bytes().first();
                wanted.is_none_or(|wanted| self.line.as_bytes().get(at) == Some(wanted))
            }
            _ => true,
        }
    }

    /// Of the first group that has one. A group without a text is the same as nothing.
    fn text_of(&self, groups: &[usize]) -> &str {
        let texts = groups.iter().map(|group| {
            let place = group * PLACES_OF_GROUP;
            (self.places[place + 1], self.places[place + 2])
        });
        let found = texts.into_iter().find(|(start, _)| *start != NOWHERE);
        found.map_or("", |(start, end)| &self.line[start..end])
    }

    /// Undoes everything, without another try.
    fn forget(&mut self, base: usize) {
        for undo in self.undo.split_off(base).into_iter().rev() {
            if let Undo::Place { place, was } = undo {
                self.places[place] = was;
            }
        }
    }

    fn take_many(&mut self, step: usize, at: usize) -> Result<Option<(usize, usize)>, TooSlow> {
        let Step::Many { class, min, max, is_greedy, is_backward } = &self.steps[step] else {
            return Ok(None);
        };
        let (at, taken) = self.skip_most(class, at, *min, *is_backward)?;
        if taken < *min {
            return Ok(None);
        }
        let left = max - min;
        if *is_greedy {
            let least = at;
            let at = if *max == u32::MAX && !is_backward {
                self.end_of_run(step, class, at)?
            } else {
                self.skip_most(class, at, left, *is_backward)?.0
            };
            if at != least {
                self.undo.push(Undo::Fewer { step, least, at });
            }
            return Ok(Some((step + 1, at)));
        }
        if left > 0 {
            self.undo.push(Undo::More { step, at, left });
        }
        Ok(Some((step + 1, at)))
    }

    fn end_of_run(&mut self, step: usize, class: &Characters, at: usize) -> Result<usize, TooSlow> {
        if self.known.is_empty() {
            self.known.resize(self.steps.len(), Known::default());
        }
        let run = &self.known[step].run;
        if run.start <= at && at < run.end {
            return Ok(run.end);
        }
        let (end, _) = self.skip_most(class, at, u32::MAX, false)?;
        self.known[step].run = at..end;
        Ok(end)
    }

    /// As many characters of a class as there are, and how many that was.
    fn skip_most(
        &self,
        class: &Characters,
        mut at: usize,
        most: u32,
        is_backward: bool,
    ) -> Result<(usize, u32), TooSlow> {
        let mut taken = 0;
        loop {
            let before = taken;
            if !is_backward {
                let limit = (most - taken).min(PIECE) as usize;
                let ascii = self.line.as_bytes()[at..].iter().take(limit);
                let length = ascii.take_while(|byte| class.has_ascii(**byte)).count();
                at += length;
                taken += codemap_text::count(length);
            }
            if taken < most
                && let Some(next) = self.skip(class, at, is_backward)
            {
                at = next;
                taken += 1;
            }
            if taken == before {
                break;
            }
            self.clock.spend((taken - before) as usize)?;
        }
        Ok((at, taken))
    }

    /// Behind the next character, if it is one of the class.
    fn skip(&self, class: &Characters, at: usize, is_backward: bool) -> Option<usize> {
        let c = self.character(at, is_backward)?;
        class.has(c).then(|| behind(at, c, is_backward))
    }

    fn skip_one(&self, at: usize, is_backward: bool) -> Option<usize> {
        self.character(at, is_backward).map(|c| behind(at, c, is_backward))
    }

    fn character(&self, at: usize, is_backward: bool) -> Option<char> {
        let place = if is_backward { at.checked_sub(1)? } else { at };
        let byte = *self.line.as_bytes().get(place)?;
        if byte.is_ascii() {
            return Some(char::from(byte));
        }
        let (before, after) = self.line.split_at(at);
        if is_backward { before.chars().next_back() } else { after.chars().next() }
    }

    /// Behind the text of a group.
    fn skip_same(
        &self,
        groups: &[usize],
        any_case: bool,
        is_backward: bool,
        at: usize,
    ) -> Option<usize> {
        let wanted = self.text_of(groups);
        let mut at = at;
        let mut skip = |wanted: char| {
            let c = self.character(at, is_backward).filter(|c| is_same(wanted, *c, any_case))?;
            at = behind(at, c, is_backward);
            Some(())
        };
        if is_backward {
            wanted.chars().rev().try_for_each(&mut skip)?;
        } else {
            wanted.chars().try_for_each(&mut skip)?;
        }
        Some(at)
    }
}

fn behind(at: usize, c: char, is_backward: bool) -> usize {
    if is_backward { at - c.len_utf8() } else { at + c.len_utf8() }
}

fn has(class: &ClassUnicode, c: char) -> bool {
    let ranges = class.ranges();
    let place = |range: &ClassUnicodeRange| {
        if range.end() < c {
            std::cmp::Ordering::Less
        } else if range.start() > c {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    };
    ranges.binary_search_by(place).is_ok()
}

fn is_same(a: char, b: char, any_case: bool) -> bool {
    if a == b || !any_case {
        return a == b;
    }
    if a.is_ascii() && b.is_ascii() {
        return a.eq_ignore_ascii_case(&b);
    }
    let mut spellings = one_of(&[(a, a)]);
    spellings.case_fold_simple();
    has(&spellings, b)
}
