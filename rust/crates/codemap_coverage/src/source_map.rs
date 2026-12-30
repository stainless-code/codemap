//! Leads from places in compiled code to the lines of its source.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::url;

/// What Node.js remembers of a script that it ran, beside the coverage.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Compiled {
    /// Of the code that ran, without the ends of the lines.
    #[serde(default)]
    line_lengths: Vec<u32>,
    #[serde(default)]
    data: Option<Data>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    #[serde(default)]
    sources: Vec<Option<String>>,
    #[serde(default)]
    source_root: Option<String>,
    mappings: String,
}

pub(crate) struct SourceMap {
    pub(crate) sources: Vec<Option<PathBuf>>,
    /// In the order of the code that ran.
    places: Vec<Place>,
}

struct Place {
    /// In the code that ran, in UTF-16 units.
    offset: u32,
    source: usize,
    /// In the source, from 1.
    line: usize,
}

impl Compiled {
    /// Nothing if Node.js found no map, or one that says nothing.
    pub(crate) fn map(self, script: &Path) -> Option<SourceMap> {
        let Data { sources, source_root, mappings } = self.data?;
        let places = places(&mappings, &self.line_lengths, sources.len())?;
        if places.is_empty() {
            return None;
        }
        let source_root = source_root.unwrap_or_default();
        let folder = script.parent().unwrap_or(script);
        let sources = sources.into_iter().map(|source| {
            let source = format!("{source_root}{}", source?);
            if source.starts_with("file:") {
                url::to_path(&source)
            } else {
                // Such as `webpack://name/./a.js`.
                (!source.contains("://")).then(|| folder.join(source))
            }
        });
        Some(SourceMap { sources: sources.collect(), places })
    }
}

impl SourceMap {
    /// The first and the last line of a source that a part of the code comes from.
    pub(crate) fn lines(&self, source: usize, start: u32, end: u32) -> Option<(usize, usize)> {
        let from = self.places.partition_point(|place| place.offset < start);
        let to = self.places.partition_point(|place| place.offset < end);
        let inside = self.places.get(from..to)?.iter().filter(|place| place.source == source);
        inside.map(|place| place.line).fold(None, |lines, line| {
            Some(lines.map_or((line, line), |(first, last): (usize, usize)| {
                (first.min(line), last.max(line))
            }))
        })
    }
}

/// <https://tc39.es/ecma426/#sec-mappings>
fn places(mappings: &str, line_lengths: &[u32], sources: usize) -> Option<Vec<Place>> {
    let mut places = Vec::new();
    let (mut source, mut line) = (0_i64, 0_i64);
    let mut start_of_line = 0_u32;
    for (index, segments) in mappings.split(';').enumerate() {
        let mut column = 0_i64;
        for segment in segments.split(',').filter(|segment| !segment.is_empty()) {
            let fields = numbers(segment)?;
            column += fields.first()?;
            // One with a single field is about code that no source has.
            let [_, source_step, line_step, _, ..] = fields[..] else { continue };
            source += source_step;
            line += line_step;
            let known = usize::try_from(source).ok().filter(|source| *source < sources)?;
            places.push(Place {
                offset: start_of_line.checked_add(u32::try_from(column).ok()?)?,
                source: known,
                line: usize::try_from(line).ok()? + 1,
            });
        }
        start_of_line =
            start_of_line.checked_add(line_lengths.get(index).copied().unwrap_or(0) + 1)?;
    }
    places.sort_by_key(|place| place.offset);
    Some(places)
}

/// Each digit has 5 bits of a number and one that says whether it goes on. The
/// lowest bit of a number is its sign.
fn numbers(segment: &str) -> Option<Vec<i64>> {
    let mut numbers = Vec::with_capacity(5);
    let (mut number, mut shift) = (0_i64, 0);
    for byte in segment.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        number |= i64::from(digit & 0b1_1111).checked_shl(shift).filter(|_| shift < 60)?;
        if digit & 0b10_0000 == 0 {
            numbers.push(if number & 1 == 0 { number >> 1 } else { -(number >> 1) });
            (number, shift) = (0, 0);
        } else {
            shift += 5;
        }
    }
    (shift == 0).then_some(numbers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_numbers_of_all_sizes() {
        assert_eq!(numbers("AAgBC"), Some(vec![0, 0, 16, 1]));
        assert_eq!(numbers("DFLx+Bh1P"), Some(vec![-1, -2, -5, -1000, -8016]));
        for broken in ["g", "A!", "gggggggggggggggA"] {
            assert_eq!(numbers(broken), None, "{broken}");
        }
    }

    #[test]
    fn a_broken_map_is_none() {
        for (mappings, sources) in [("AAAA,g", 1), ("ACAA", 1), ("ADAA", 1), ("AADA", 1)] {
            assert!(places(mappings, &[9], sources).is_none(), "{mappings}");
        }
        // A step behind the end of the last line.
        assert_eq!(places("AAAA;;;AACA", &[3], 1).unwrap()[1].offset, 6);
    }
}
