//! What belongs to a type: what stands in it, and what its `impl` blocks add, in
//! whatever file they are.

use rustc_hash::FxHashMap;

use crate::rows::{Kind, Name};
use crate::{Crates, Declared, Found};

/// The blocks of each type, and the traits of each type and trait.
#[derive(Debug, Default)]
pub(crate) struct Members {
    /// Places in `Sources::blocks`, by the symbol of the type.
    blocks: FxHashMap<i64, Vec<usize>>,
    /// The type of each block, if it is one of the project.
    owners: Vec<Option<i64>>,
    /// The trait of each block, and whether it is one of the project.
    traits: Vec<Option<i64>>,
}

/// `Store::new`, or `store.find()` once somebody knows what `store` is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Member<'a> {
    pub file: &'a str,
    /// `symbols.id`
    pub id: i64,
}

/// A trait can stand above another one, and that above the first.
const MOST_TRAITS: usize = 64;

impl Members {
    pub(crate) fn of(crates: &Crates) -> Self {
        let mut found = Self::default();
        for (at, block) in crates.sources.blocks.iter().enumerate() {
            let owner = crates.type_at(block.file, block.outer, &[block.owner]);
            if let Some(owner) = owner {
                found.blocks.entry(owner).or_default().push(at);
            }
            found.owners.push(owner);
            let of_trait = block.of_trait.as_ref();
            let of_trait = of_trait.and_then(|path| crates.trait_at(block.file, block.outer, path));
            found.traits.push(of_trait);
        }
        found
    }
}

impl Crates {
    fn type_at(&self, file: usize, scope: u32, path: &[Name]) -> Option<i64> {
        let found = self.find_names(file, scope, path).ok()?;
        type_in(&found).map(|item| item.id)
    }

    fn trait_at(&self, file: usize, scope: u32, path: &[Name]) -> Option<i64> {
        let found = self.find_names(file, scope, path).ok()?;
        found.items.iter().find(|item| item.kind == Kind::Trait).map(|item| item.id)
    }

    /// The type that the scope of a body belongs to: `Self` in an `impl`.
    pub fn type_of_body(&self, file: &str, scope: u32) -> Option<i64> {
        let file = self.sources.file(file)?;
        if let Some(&own) = self.sources.type_of_body.get(&(file, scope)) {
            return Some(own);
        }
        let blocks = &self.sources.blocks;
        let at = blocks.binary_search_by_key(&(file, scope), |one| (one.file, one.scope)).ok()?;
        self.members.owners[at]
    }

    /// The functions, constants, fields and variants with this name, in the order of
    /// the compiler: those of the type itself, then those of its traits, then those
    /// that a trait writes for all. Several, if only the types say which one it is.
    pub fn members(&self, of_type: i64, name: &str) -> Vec<Member<'_>> {
        let name = self.sources.names.find(name);
        let blocks = self.members.blocks.get(&of_type).map_or(&[][..], |blocks| blocks);
        let of_blocks = |of_trait: bool| {
            let blocks = blocks.iter().map(|&at| &self.sources.blocks[at]);
            let blocks = blocks.filter(move |block| block.of_trait.is_some() == of_trait);
            blocks.map(|block| (block.file, block.scope))
        };
        let own = self.sources.bodies.get(&of_type).copied().into_iter().chain(of_blocks(false));
        let mut found = self.named(own, name);
        if found.is_empty() {
            found = self.named(of_blocks(true), name);
        }
        if found.is_empty() {
            found = self.named(self.traits_of(of_type).into_iter(), name);
        }
        found
    }

    fn named(&self, bodies: impl Iterator<Item = (usize, u32)>, name: Name) -> Vec<Member<'_>> {
        let mut found = Vec::new();
        for (file, scope) in bodies {
            let members = self.sources.members.get(&(file, scope)).into_iter().flatten();
            let named = members.filter(|(own, _)| *own == name);
            found.extend(named.map(|&(_, id)| Member { file: &self.sources.files[file], id }));
        }
        found
    }

    /// The bodies of the traits of the project that a type has, or that stand above a
    /// trait.
    fn traits_of(&self, of_type: i64) -> Vec<(usize, u32)> {
        let blocks = self.members.blocks.get(&of_type).into_iter().flatten();
        let mut all: Vec<i64> = blocks.filter_map(|&at| self.members.traits[at]).collect();
        let mut open = vec![of_type];
        open.extend(&all);
        while let Some(one) = open.pop().filter(|_| all.len() < MOST_TRAITS) {
            let Some(&(file, body)) = self.sources.bodies.get(&one) else { continue };
            let outer = self.sources.scopes[file][body as usize].parent.unwrap_or(0);
            for path in self.sources.above.get(&one).into_iter().flatten() {
                if let Some(above) = self.trait_at(file, outer, path)
                    && !all.contains(&above)
                {
                    all.push(above);
                    open.push(above);
                }
            }
        }
        all.iter().filter_map(|one| self.sources.bodies.get(one).copied()).collect()
    }
}

/// What a name means where a type stands.
pub(crate) fn type_in<'a>(found: &Found<'a>) -> Option<Declared<'a>> {
    let is_type = |item: &&Declared| matches!(item.kind, Kind::Type | Kind::Alias | Kind::Trait);
    found.items.iter().find(is_type).copied().filter(|_| found.rest == 0)
}
