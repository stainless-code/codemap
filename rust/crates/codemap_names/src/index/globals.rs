use codemap_text::globals::{GLOBALS, TYPE_GLOBALS};
use rustc_hash::FxHashSet;

use super::resolve::Space;
use crate::texts::{Name, Texts};

pub(super) struct Globals {
    anywhere: FxHashSet<Name>,
    types: FxHashSet<Name>,
}

impl Globals {
    pub(super) fn new(texts: &mut Texts) -> Self {
        Self {
            anywhere: GLOBALS.iter().map(|name| texts.name(name)).collect(),
            types: TYPE_GLOBALS.iter().map(|name| texts.name(name)).collect(),
        }
    }

    pub(super) fn has(&self, name: Name, space: Space) -> bool {
        self.anywhere.contains(&name) || space == Space::Type && self.types.contains(&name)
    }
}
