use indexmap::IndexMap;

use crate::walk::{Edge, WalkedNode};

/// What a row says about the target.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Group {
    Certain,
    ViaBase,
    ByName,
    /// They make an object with the function in it.
    Holders,
    Subtypes,
    Importers,
    Uses,
    Callees,
    Imports,
}

pub(crate) fn group_of(edge: Edge) -> Group {
    match edge {
        Edge::CalledBy => Group::Certain,
        Edge::CalledViaBase => Group::ViaBase,
        Edge::CalledByName => Group::ByName,
        Edge::CreatedBy => Group::Holders,
        Edge::ExtendedBy | Edge::ImplementedBy => Group::Subtypes,
        Edge::DependedOnBy | Edge::ImportedBy => Group::Importers,
        Edge::UsedBy => Group::Uses,
        Edge::Calls | Edge::Creates => Group::Callees,
        Edge::DependsOn | Edge::Imports => Group::Imports,
    }
}

pub(crate) fn heading_of(edge: Edge, depth: u32, by_name: bool, is_of_property: bool) -> String {
    let group = group_of(edge);
    if is_of_property && group == Group::Uses {
        let heading =
            if by_name { "Only the name fits, may use another one" } else { "Uses this one" };
        return heading.to_owned();
    }
    let (direct, behind) = match group {
        Group::Certain => ("Direct callers", "Callers"),
        Group::ViaBase => {
            ("Through an interface or a base class, may run another class", "Callers")
        }
        Group::ByName => ("Only the name fits, may call something else", "Callers"),
        Group::Holders => ("Creates the object that holds it", "Callers"),
        Group::Subtypes => ("Extend or implement it", "Extend or implement one of those"),
        Group::Importers => ("Imported in", "Imported in"),
        Group::Uses => ("Used without a call", "Used without a call"),
        Group::Callees => ("Calls", "Calls"),
        Group::Imports => ("Imports", "Imports"),
    };
    if depth == 1 { direct.to_owned() } else { format!("{behind}, step {depth}") }
}

/// The rows one step away, by what they say.
pub(crate) struct DirectRows<'a>(IndexMap<Group, Vec<&'a WalkedNode>>);

impl<'a> DirectRows<'a> {
    pub(crate) fn among(rows: &'a [WalkedNode]) -> Self {
        let mut groups: IndexMap<Group, Vec<&WalkedNode>> = IndexMap::new();
        for row in rows.iter().filter(|row| row.depth == 1) {
            groups.entry(group_of(row.edge)).or_default().push(row);
        }
        Self(groups)
    }

    pub(crate) fn of(&self, group: Group) -> &[&'a WalkedNode] {
        self.0.get(&group).map_or(&[], Vec::as_slice)
    }

    /// Certain ones or not.
    pub(crate) fn callers(&self) -> usize {
        [Group::Certain, Group::ViaBase, Group::ByName]
            .map(|group| self.of(group).len())
            .iter()
            .sum()
    }
}
