use std::rc::Rc;

use codemap_text::count;
use rustc_hash::FxHashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Name(u32);

impl Name {
    pub(crate) const DEFAULT: Self = Self(0);
    pub(crate) const STAR: Self = Self(1);
    pub(crate) const THIS: Self = Self(2);
    pub(crate) const SUPER: Self = Self(3);
    pub(crate) const THEN: Self = Self(4);
}

/// In the order of the constants above.
const KNOWN_NAMES: [&str; 5] = ["default", "*", "this", "super", "then"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct File(u32);

/// Every name and path once. All else in this crate holds their numbers.
pub(crate) struct Texts {
    names: Numbers,
    files: Numbers,
}

impl Texts {
    pub(crate) fn new() -> Self {
        let mut names = Numbers::default();
        for name in KNOWN_NAMES {
            names.number_of(name);
        }
        Self { names, files: Numbers::default() }
    }

    pub(crate) fn name(&mut self, text: &str) -> Name {
        Name(self.names.number_of(text))
    }

    pub(crate) fn known_name(&self, text: &str) -> Option<Name> {
        self.names.numbers.get(text).copied().map(Name)
    }

    pub(crate) fn name_text(&self, name: Name) -> &str {
        self.names.text_of(name.0)
    }

    pub(crate) fn file(&mut self, path: &str) -> File {
        File(self.files.number_of(path))
    }

    pub(crate) fn path(&self, file: File) -> &str {
        self.files.text_of(file.0)
    }
}

#[derive(Default)]
struct Numbers {
    numbers: FxHashMap<Rc<str>, u32>,
    texts: Vec<Rc<str>>,
}

impl Numbers {
    fn number_of(&mut self, text: &str) -> u32 {
        if let Some(&number) = self.numbers.get(text) {
            return number;
        }
        let number = count(self.texts.len());
        let text: Rc<str> = text.into();
        self.texts.push(Rc::clone(&text));
        self.numbers.insert(text, number);
        number
    }

    fn text_of(&self, number: u32) -> &str {
        &self.texts[number as usize]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_constants_are_the_first_names() {
        let texts = Texts::new();
        let known = [Name::DEFAULT, Name::STAR, Name::THIS, Name::SUPER, Name::THEN];
        assert_eq!(known.map(|name| texts.name_text(name)), KNOWN_NAMES);
    }
}
