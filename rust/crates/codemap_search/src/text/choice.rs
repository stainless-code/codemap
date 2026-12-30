//! Which hits are shown when there are too many, and what isn't shown.

use codemap_project::Refusal;
use codemap_text::js;
use rustc_hash::FxHashMap;

use super::{Count, Folder, Found, Hit, Limit, MoreInSymbol, NotShown, Section, SectionCount};
use crate::EnclosingSymbol;

const SHOWN_AT_ONCE: usize = 50;
const SHOWN_PER_SYMBOL: usize = 3;
const SHOWN_UNITS: i64 = 8_600;
const UNITS_KEPT_PER_SECTION: i64 = 1_200;
const LINES_NAMED: usize = 5;
/// The line break, the spaces and the number.
const LINE_EXTRA: i64 = 14;
const HEADING_EXTRA: i64 = 30;
const MORE_LINES: i64 = 50;

impl Section {
    /// Of more hits than all could be shown.
    const fn shown_of_many(self) -> usize {
        match self {
            Self::Code => 50,
            Self::Tests | Self::Other => 10,
        }
    }
}

pub(super) fn count(files: impl IntoIterator<Item = usize>) -> Count {
    files.into_iter().fold(Count::default(), |all, lines| Count {
        lines: all.lines + lines,
        files: all.files + 1,
    })
}

/// What still fits into the answer.
struct Room {
    hits: usize,
    /// UTF-16 units. Below zero, a hit was longer than what was left.
    units: i64,
    per_symbol: usize,
}

pub(super) fn choose<E: From<Refusal>>(
    files: &[Found],
    asked: &[Section],
    limit: Limit,
    mut read: impl FnMut(&Found) -> Result<Vec<Hit>, E>,
) -> Result<Vec<Hit>, E> {
    let sections: Vec<(Section, Vec<&Found>)> = asked
        .iter()
        .map(|&section| (section, files.iter().filter(|file| file.section == section).collect()))
        .filter(|(_, found): &(_, Vec<_>)| !found.is_empty())
        .collect();
    let all = count(sections.iter().flat_map(|(_, found)| found.iter().map(|file| file.lines)));
    let is_cut = limit == Limit::Choice && all.lines > SHOWN_AT_ONCE;
    let mut room = Room {
        hits: if let Limit::Most(most) = limit { most } else { usize::MAX },
        units: if limit == Limit::Choice { SHOWN_UNITS } else { i64::MAX },
        per_symbol: if is_cut { SHOWN_PER_SYMBOL } else { usize::MAX },
    };
    let mut shown = Vec::new();
    for (index, (section, found)) in sections.iter().enumerate() {
        if is_cut {
            room.hits = if asked.len() == 1 { SHOWN_AT_ONCE } else { section.shown_of_many() };
        }
        let later = i64::try_from(sections.len() - 1 - index).unwrap_or(i64::MAX);
        let kept = UNITS_KEPT_PER_SECTION * later;
        room.units -= kept;
        for file in found {
            if room.hits == 0 || room.units <= 0 {
                break;
            }
            shown.append(&mut take(read(file)?, &mut room));
        }
        room.units = room.units.max(0).saturating_add(kept);
    }
    Ok(shown)
}

#[derive(Default)]
struct Group {
    shown: usize,
    /// The place of its last shown hit.
    last: usize,
    hidden: Vec<u32>,
}

/// The hits of one file that fit.
fn take(hits: Vec<Hit>, room: &mut Room) -> Vec<Hit> {
    let mut names: FxHashMap<Option<(u32, String)>, usize> = FxHashMap::default();
    let mut groups: Vec<Group> = Vec::new();
    let mut taken: Vec<Hit> = Vec::new();
    for hit in hits {
        let key = hit.symbol.as_ref().map(|symbol| (symbol.line_start, symbol.name.clone()));
        let group = *names.entry(key).or_insert(groups.len());
        if group == groups.len() {
            groups.push(Group::default());
        }
        let group = &mut groups[group];
        let heading = hit.symbol.as_ref().filter(|_| group.shown == 0).map_or(0, heading_length);
        let path = if taken.is_empty() { units(&hit.file_path) + 1 } else { 0 };
        let length = line_length(js::trim(&hit.text)) + path + heading;
        if room.units < length {
            room.units = 0;
        }
        if room.hits == 0 || room.units <= 0 || group.shown == room.per_symbol {
            group.hidden.push(hit.line_start);
            continue;
        }
        room.hits -= 1;
        room.units -= length;
        let around = hit.before.iter().chain(&hit.after).flatten();
        room.units -= around.map(|line| line_length(line)).sum::<i64>();
        group.shown += 1;
        group.last = taken.len();
        taken.push(hit);
    }
    for group in groups.iter().filter(|group| group.shown > 0 && !group.hidden.is_empty()) {
        room.units -= MORE_LINES;
        taken[group.last].more_in_symbol = Some(MoreInSymbol {
            lines: group.hidden.len(),
            first_lines: group.hidden.iter().take(LINES_NAMED).copied().collect(),
        });
    }
    taken
}

fn units(text: &str) -> i64 {
    js::utf16_len(text).into()
}

fn line_length(line: &str) -> i64 {
    units(line) + LINE_EXTRA
}

fn heading_length(symbol: &EnclosingSymbol) -> i64 {
    units(&symbol.name) + symbol.inside.as_deref().map_or(0, units) + HEADING_EXTRA
}

pub(super) fn count_sections(files: &[Found], hits: &[Hit]) -> Vec<SectionCount> {
    let mut shown: FxHashMap<&str, usize> = FxHashMap::default();
    for hit in hits {
        *shown.entry(&hit.file_path).or_default() += 1;
    }
    let sections = Section::ALL.into_iter().filter_map(|section| {
        let found: Vec<_> = files.iter().filter(|file| file.section == section).collect();
        let hidden: Vec<_> = found
            .iter()
            .map(|file| {
                let shown = shown.get(&*file.path).copied().unwrap_or(0);
                (&*file.path, file.lines.saturating_sub(shown))
            })
            .filter(|(_, lines)| *lines > 0)
            .collect();
        let count_all = count(found.iter().map(|file| file.lines));
        (count_all.lines > 0).then(|| SectionCount {
            section,
            count: count_all,
            not_shown: NotShown {
                count: count(hidden.iter().map(|(_, lines)| *lines)),
                folders: count_folders(&hidden),
            },
        })
    });
    sections.collect()
}

const FOLDERS_NAMED: usize = 8;
const FOLDER_UNITS: i64 = 300;
const DEEPEST: usize = 6;
const SHALLOWEST: usize = 2;

/// The folders with the most lines, as deep as few enough names are left.
fn count_folders(files: &[(&str, usize)]) -> Vec<Folder> {
    let mut depth = DEEPEST;
    let mut folders = group(files, depth);
    while depth > SHALLOWEST && folders.len() > FOLDERS_NAMED {
        depth -= 1;
        folders = group(files, depth);
    }
    folders.sort_by(|a, b| {
        b.count.lines.cmp(&a.count.lines).then_with(|| js::compare(&a.folder, &b.folder))
    });
    let mut left = FOLDER_UNITS;
    folders
        .into_iter()
        .take(FOLDERS_NAMED)
        .take_while(|one| {
            left -= units(&one.folder);
            left >= 0
        })
        .collect()
}

fn group(files: &[(&str, usize)], depth: usize) -> Vec<Folder> {
    let mut places: FxHashMap<&str, usize> = FxHashMap::default();
    let mut folders: Vec<Folder> = Vec::new();
    for (path, lines) in files {
        let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
        let end = folder.match_indices('/').nth(depth - 1).map_or(folder.len(), |(at, _)| at);
        let folder = if end == 0 { "." } else { &folder[..end] };
        let place = *places.entry(folder).or_insert(folders.len());
        if place == folders.len() {
            folders.push(Folder { folder: folder.to_owned(), count: Count::default() });
        }
        folders[place].count.lines += lines;
        folders[place].count.files += 1;
    }
    folders
}
