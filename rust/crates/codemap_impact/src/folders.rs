use codemap_text::js;
use indexmap::IndexMap;

pub(crate) const FOLDERS_NAMED: usize = 8;
const DEEPEST: usize = 6;
const SHALLOWEST: usize = 2;

/// By folder, those with the most first. The folders are as deep as an answer
/// has room for.
pub(crate) fn group_by_folder<'a, T>(
    items: &[&'a T],
    path_of: impl Fn(&'a T) -> &'a str,
) -> Vec<(String, Vec<&'a T>)> {
    let group_at = |depth: usize| {
        let mut groups: IndexMap<String, Vec<&'a T>> = IndexMap::new();
        for item in items {
            let folder = path_of(item).rsplit_once('/').map_or("", |(folder, _)| folder);
            let folder: Vec<_> = folder.split('/').take(depth).collect();
            groups.entry(folder.join("/")).or_default().push(*item);
        }
        groups
    };
    let mut groups = group_at(DEEPEST);
    for depth in (SHALLOWEST..DEEPEST).rev() {
        if groups.len() <= FOLDERS_NAMED {
            break;
        }
        groups = group_at(depth);
    }
    let mut groups: Vec<_> = groups
        .into_iter()
        .map(|(folder, inside)| (if folder.is_empty() { ".".to_owned() } else { folder }, inside))
        .collect();
    groups.sort_by(|(a, in_a), (b, in_b)| {
        in_b.len().cmp(&in_a.len()).then_with(|| js::compare(a, b))
    });
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_are_as_deep_as_there_is_room() {
        let paths: Vec<String> = (0..9).map(|n| format!("a/b/c{n}/d.ts")).collect();
        let few: Vec<_> = paths.iter().take(2).collect();
        let folders = |items: &[&String]| {
            let groups = group_by_folder(items, |path| path);
            groups.into_iter().map(|(folder, inside)| (folder, inside.len())).collect::<Vec<_>>()
        };
        assert_eq!(folders(&few), [("a/b/c0".to_owned(), 1), ("a/b/c1".to_owned(), 1)]);
        assert_eq!(folders(&paths.iter().collect::<Vec<_>>()), [("a/b".to_owned(), 9)]);
        assert_eq!(folders(&[&"a.ts".to_owned()]), [(".".to_owned(), 1)]);
    }
}
