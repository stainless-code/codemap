//! What the paths of a project in Java say.

use std::cmp::Reverse;

pub fn has_java_ending(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ending)| ending.eq_ignore_ascii_case("java"))
}

/// Which of these files a file means, if several declare the same full name.
///
/// The one that shares most folders with it, and otherwise the one with the shortest way: a
/// project can have a module for each platform, and tests beside the code.
pub fn nearest_in_java<'a>(
    from: &str,
    paths: impl DoubleEndedIterator<Item = &'a str> + ExactSizeIterator,
) -> Option<usize> {
    let near = |(_, path): &(usize, &str)| {
        let shared = from.split('/').zip(path.split('/')).take_while(|(a, b)| a == b).count();
        (shared, !is_test(path), Reverse(path.split('/').count()))
    };
    // `max_by_key` gives the last one of several, and the first one has to count.
    paths.enumerate().rev().max_by_key(near).map(|(place, _)| place)
}

/// The folders of Gradle and Maven.
fn is_test(path: &str) -> bool {
    path.split('/').any(|folder| matches!(folder, "test" | "tests" | "testFixtures"))
}

#[cfg(test)]
mod tests {
    use super::nearest_in_java;

    #[test]
    fn the_nearest_module_is_meant() {
        let lists = ["android/src/a/List.java", "jre/src/a/List.java", "jre/test/a/List.java"];
        for (from, expected) in [
            ("android/src/b/Use.java", 0),
            ("jre/src/b/Use.java", 1),
            ("jre/test/b/Use.java", 2),
            // Neither is nearer: not the one of the tests, and always the same.
            ("tools/Use.java", 0),
        ] {
            assert_eq!(nearest_in_java(from, lists.into_iter()), Some(expected), "{from}");
        }
        assert_eq!(nearest_in_java("a.java", [].into_iter()), None);
    }
}
