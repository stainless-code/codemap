//! The languages, each with its table.

mod java;

use std::sync::LazyLock;

use crate::grammar::Numbered;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    Java,
}

static JAVA: LazyLock<Numbered> = LazyLock::new(|| Numbered::new(&java::GRAMMAR));

impl Language {
    pub const ALL: [Self; 1] = [Self::Java];

    pub fn of(path: &str) -> Option<Self> {
        let name = path.rsplit('/').next().unwrap_or(path);
        let (_, ending) = name.rsplit_once('.')?;
        Self::ALL
            .into_iter()
            .find(|language| language.endings().iter().any(|one| one.eq_ignore_ascii_case(ending)))
    }

    /// In `files.language`.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Java => "java",
        }
    }

    pub const fn endings(self) -> &'static [&'static str] {
        match self {
            Self::Java => &["java"],
        }
    }

    pub(crate) fn grammar(self) -> &'static Numbered {
        match self {
            Self::Java => &JAVA,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Language;

    #[test]
    fn a_file_has_the_language_of_its_ending() {
        for (path, expected) in [
            ("a/B.java", Some(Language::Java)),
            ("a/B.JAVA", Some(Language::Java)),
            ("a.java/b", None),
            ("java", None),
            ("a.javascript", None),
        ] {
            assert_eq!(Language::of(path), expected, "{path}");
        }
    }
}
