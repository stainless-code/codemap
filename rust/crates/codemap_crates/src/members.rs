//! What belongs to a type: what stands in it, and what its `impl` blocks add, in
//! whatever file they are.

use std::collections::BTreeSet;

use rustc_hash::FxHashMap;

use crate::rows::{Item, Name};
use crate::{Crates, Declared};

/// The blocks of each type, and the traits of each type and trait.
#[derive(Debug, Default)]
pub(crate) struct Members {
    /// Places in `Sources::blocks`, by the symbol of the type.
    blocks: FxHashMap<i64, Vec<usize>>,
    /// The type of each block, if it is one of the project.
    owners: Vec<Option<(usize, Item)>>,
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
const MOST_ALIASES: usize = 8;

impl Members {
    pub(crate) fn of(crates: &Crates) -> Self {
        let mut found = Self::default();
        for (at, block) in crates.sources.blocks.iter().enumerate() {
            let owner = crates.type_at(block.file, block.outer, &block.owner);
            if let Some((_, owner)) = owner {
                found.blocks.entry(owner.id).or_default().push(at);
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
    fn type_at(&self, file: usize, scope: u32, path: &[Name]) -> Option<(usize, Item)> {
        let found = self.find_names(file, scope, path).ok()?;
        let own = found.type_itself()?;
        Some((self.sources.file(own.file)?, Item { id: own.id, kind: own.kind }))
    }

    /// Follows `type Range = Match;` to `Match`.
    fn without_alias(&self, mut of_type: i64) -> i64 {
        for _ in 0..MOST_ALIASES {
            let target = self.sources.aliases.get(&of_type).and_then(|path| {
                let (file, scope) = *self.sources.place_of.get(&of_type)?;
                self.type_at(file, scope, path)
            });
            let Some((_, next)) = target else { break };
            of_type = next.id;
        }
        of_type
    }

    /// Whether it stands in the body itself, like a variant.
    pub(crate) fn has_own_member(&self, of_type: i64, name: Name) -> bool {
        let body = self.sources.bodies.get(&of_type);
        let members = body.and_then(|body| self.sources.members.get(body));
        members.into_iter().flatten().any(|one| one.name == name)
    }

    fn trait_at(&self, file: usize, scope: u32, path: &[Name]) -> Option<i64> {
        let found = self.find_names(file, scope, path).ok()?;
        found.trait_itself().map(|item| item.id)
    }

    /// Where a symbol stands: its file, and the scope that declares it.
    pub fn place_of(&self, symbol: i64) -> Option<(&str, u32)> {
        let (file, scope) = *self.sources.place_of.get(&symbol)?;
        Some((&self.sources.files[file], scope))
    }

    /// The type that the scope of a body belongs to: `Self` in an `impl`.
    pub fn type_of_body(&self, file: &str, scope: u32) -> Option<i64> {
        self.type_of(self.sources.file(file)?, scope).map(|own| own.id)
    }

    pub(crate) fn type_of(&self, file: usize, scope: u32) -> Option<Declared<'_>> {
        if let Some(&item) = self.sources.type_of_body.get(&(file, scope)) {
            return Some(self.declared(file, item));
        }
        let blocks = &self.sources.blocks;
        let at = blocks.binary_search_by_key(&(file, scope), |one| (one.file, one.scope)).ok()?;
        self.members.owners[at].map(|(file, item)| self.declared(file, item))
    }

    /// From the file of a type to that of an `impl` which adds to it. If the type is
    /// from elsewhere, from the file of the trait. If the trait stands beside the
    /// `impl`, whoever uses it names it.
    pub fn files_of_blocks(&self) -> BTreeSet<(&str, &str)> {
        let path = |file: usize| &*self.sources.files[file];
        let mut all = BTreeSet::new();
        for (at, block) in self.sources.blocks.iter().enumerate() {
            let of_trait = self.members.traits[at];
            let of_trait = of_trait.and_then(|id| Some(self.sources.place_of.get(&id)?.0));
            let owner = self.members.owners[at].map(|(file, _)| file);
            if let Some(from) = owner.or(of_trait)
                && from != block.file
                && of_trait != Some(block.file)
            {
                all.insert((path(from), path(block.file)));
            }
        }
        all
    }

    /// The functions, constants and variants with this name, in the order of
    /// the compiler: those of the type itself, then those of its traits, then those
    /// that a trait writes for all. Several, if only the types say which one it is.
    pub fn members(&self, of_type: i64, name: &str) -> Vec<Member<'_>> {
        self.all_members(of_type, name, false)
    }

    /// The method in the only `impl<T> Ext for T` beside the trait: what a call of the
    /// trait's method runs for most types.
    pub fn for_any(&self, of_trait: Member, name: &str) -> Option<Member<'_>> {
        let file = self.sources.file(of_trait.file)?;
        let name = self.sources.names.find(name);
        let blocks = self.sources.blocks.iter().zip(&self.members.owners);
        let of_any = blocks.filter(|(block, owner)| block.file == file && owner.is_none());
        let bodies = of_any.map(|(block, _)| (block.file, block.scope));
        let [only] = self.named(bodies, name, false)[..] else { return None };
        Some(only)
    }

    /// The field with this name, which can also be the name of a function.
    pub fn field(&self, of_type: i64, name: &str) -> Option<Member<'_>> {
        self.all_members(of_type, name, true).first().copied()
    }

    fn all_members(&self, of_type: i64, name: &str, is_field: bool) -> Vec<Member<'_>> {
        let of_type = self.without_alias(of_type);
        let name = self.sources.names.find(name);
        let blocks = self.members.blocks.get(&of_type).map_or(&[][..], |blocks| blocks);
        let of_blocks = |of_trait: bool| {
            let blocks = blocks.iter().map(|&at| &self.sources.blocks[at]);
            let blocks = blocks.filter(move |block| block.of_trait.is_some() == of_trait);
            blocks.map(|block| (block.file, block.scope))
        };
        let own = self.sources.bodies.get(&of_type).copied().into_iter().chain(of_blocks(false));
        let mut found = self.named(own, name, is_field);
        // In one file, the compiler takes only one for each system: the first one stands
        // for all.
        if found.iter().all(|one| one.file == found[0].file) {
            found.truncate(1);
        }
        // Not here: `impl From<A> for Store` and `impl From<B> for Store` both have `from`.
        if found.is_empty() {
            found = self.named(of_blocks(true), name, is_field);
        }
        if found.is_empty() {
            found = self.named(self.traits_of(of_type).into_iter(), name, is_field);
        }
        found
    }

    fn named(
        &self,
        bodies: impl Iterator<Item = (usize, u32)>,
        name: Name,
        is_field: bool,
    ) -> Vec<Member<'_>> {
        let mut found = Vec::new();
        for (file, scope) in bodies {
            let members = self.sources.members.get(&(file, scope)).into_iter().flatten();
            let named = members.filter(|one| one.name == name && one.is_field == is_field);
            found.extend(named.map(|one| Member { file: &self.sources.files[file], id: one.id }));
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
