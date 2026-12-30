//! Files that are the same as a whole, apart from their imports. They are copies
//! even if the rest is short.

use codemap_text::count;
use rustc_hash::FxHashMap;

use crate::code::{Code, File, Section};
use crate::repeats::MOST_PLACES;
use crate::{Copied, Group};

/// Those with too little code to be found otherwise. The imports of a file count
/// here, so that it isn't about files with a line or two.
pub(crate) fn whole_files(code: &Code, tokens: &[u32], min_tokens: u32) -> Vec<Group> {
    let mut same: FxHashMap<Vec<u32>, Group> = FxHashMap::default();
    let in_code =
        |tokens: &[u32]| count(tokens.iter().filter(|&&token| !code.is_marker(token)).count());
    for file in &code.files {
        let length = in_code(&tokens[file.start as usize..file.end as usize]);
        let own = own_tokens(file, tokens);
        if length < min_tokens || in_code(&own) >= min_tokens {
            continue;
        }
        let parts = file.parts(Section::Code);
        let (Some(first), Some(last)) = (parts.first(), parts.last()) else { continue };
        let all = first.start..last.end;
        let copied = Copied {
            start: count(all.start),
            length: in_code(&tokens[all.clone()]),
            last_token: count(all.len() - 1),
        };
        let group = same.entry(own).or_insert_with(|| Group {
            length,
            copies: Vec::new(),
            is_imports: false,
        });
        group.length = group.length.min(length);
        group.copies.push(copied);
    }
    let mut groups: Vec<Group> = same
        .into_values()
        .filter(|group| (2..=MOST_PLACES).contains(&group.copies.len()))
        .collect();
    groups.sort_by_key(|group| group.copies[0].start);
    groups
}

fn own_tokens(file: &File, tokens: &[u32]) -> Vec<u32> {
    file.parts(Section::Code).into_iter().flat_map(|part| &tokens[part]).copied().collect()
}
