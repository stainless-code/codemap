use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use serde::Serialize;

use super::places::name_places;
use super::{StepUse, WalkStep};
use crate::place::Place;
use crate::sql::is_false;
use crate::sql::is_zero;
use crate::test_files::find_test_files;

const MAX_NAMES: usize = 3;

/// Where a caller could hide, each list with the names of the target first.
#[derive(Clone, Debug, Default, Serialize)]
pub struct NotChecked {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub same_name: Vec<SameName>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_same_name: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub passed_on: Vec<PassedOn>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_passed_on: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub module_passed_on: Vec<ModulePassedOn>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_module_passed_on: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub creators: Vec<Creator>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_creators: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub own_versions: Vec<OwnVersion>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_own_versions: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub in_components: Vec<Imports>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_in_components: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub imports_to_no_file: Vec<Imports>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_imports_to_no_file: usize,
}

/// `.save` on something whose type nobody knows.
#[derive(Clone, Debug, Serialize)]
pub struct SameName {
    pub name: String,
    pub uses: usize,
    #[serde(skip_serializing_if = "is_false")]
    pub more_uses: bool,
}

/// The function itself is handed on.
#[derive(Clone, Debug, Serialize)]
pub struct PassedOn {
    pub name: String,
    #[serde(skip_serializing_if = "is_false")]
    pub only_tests: bool,
    pub first_use: String,
    pub uses: usize,
}

/// The object of its file is handed on, or the object that holds it.
#[derive(Clone, Debug, Serialize)]
pub struct ModulePassedOn {
    pub name: String,
    #[serde(skip_serializing_if = "is_false")]
    pub only_tests: bool,
    pub uses: usize,
    pub places: Vec<String>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_uses: usize,
}

/// A function that makes the function.
#[derive(Clone, Debug, Serialize)]
pub struct Creator {
    pub name: String,
    #[serde(flatten)]
    pub place: Place,
}

/// What a class below has in place of the member.
#[derive(Clone, Debug, Serialize)]
pub struct OwnVersion {
    pub name: String,
    #[serde(flatten)]
    pub place: Place,
    pub calls: usize,
    pub first_call: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Imports {
    pub name: String,
    pub first_import: String,
    pub files: usize,
}

trait Named {
    fn name(&self) -> &str;
}

macro_rules! named {
    ($($item:ty),+) => {
        $(impl Named for $item {
            fn name(&self) -> &str {
                &self.name
            }
        })+
    };
}
named!(SameName, PassedOn, ModulePassedOn, Creator, OwnVersion, Imports);

/// Puts together what goes into the answer.
pub(super) struct List<'a> {
    db: &'a Connection,
    steps: &'a [WalkStep],
    target_names: FxHashSet<&'a str>,
    list: NotChecked,
}

impl<'a> List<'a> {
    pub(super) fn new(
        db: &'a Connection,
        steps: &'a [WalkStep],
        target_names: FxHashSet<&'a str>,
    ) -> Self {
        Self { db, steps, target_names, list: NotChecked::default() }
    }

    pub(super) fn finish(self) -> Option<NotChecked> {
        let list = self.list;
        let is_empty = list.same_name.is_empty()
            && list.passed_on.is_empty()
            && list.module_passed_on.is_empty()
            && list.creators.is_empty()
            && list.own_versions.is_empty()
            && list.in_components.is_empty()
            && list.imports_to_no_file.is_empty();
        (!is_empty).then_some(list)
    }

    pub(super) fn same_name(&mut self, items: Vec<SameName>) {
        (self.list.same_name, self.list.more_same_name) = self.first_of(items);
    }

    pub(super) fn creators(&mut self, items: Vec<Creator>) {
        (self.list.creators, self.list.more_creators) = self.first_of(items);
    }

    pub(super) fn own_versions(&mut self, items: Vec<OwnVersion>) {
        (self.list.own_versions, self.list.more_own_versions) = self.first_of(items);
    }

    pub(super) fn passed_on(&mut self, uses: &[StepUse]) -> rusqlite::Result<()> {
        let tests = self.tests_among(uses)?;
        let items = self.by_name(uses).into_iter().map(|(name, places)| PassedOn {
            name,
            only_tests: places.iter().all(|place| tests.contains(&place.file_path)),
            first_use: places[0].to_string(),
            uses: places.len(),
        });
        (self.list.passed_on, self.list.more_passed_on) = self.first_of(items.collect());
        Ok(())
    }

    pub(super) fn module_passed_on(&mut self, uses: &[StepUse]) -> rusqlite::Result<()> {
        let tests = self.tests_among(uses)?;
        let items = self.by_name(uses).into_iter().map(|(name, places)| {
            let (named, more_uses) = name_places(places.iter());
            ModulePassedOn {
                name,
                only_tests: places.iter().all(|place| tests.contains(&place.file_path)),
                uses: places.len(),
                places: named,
                more_uses,
            }
        });
        (self.list.module_passed_on, self.list.more_module_passed_on) =
            self.first_of(items.collect());
        Ok(())
    }

    pub(super) fn in_components(&mut self, imports: &[StepUse]) {
        (self.list.in_components, self.list.more_in_components) =
            self.first_of(self.imports_by_name(imports));
    }

    pub(super) fn imports_to_no_file(&mut self, imports: &[StepUse]) {
        (self.list.imports_to_no_file, self.list.more_imports_to_no_file) =
            self.first_of(self.imports_by_name(imports));
    }

    fn first_of<T: Named>(&self, mut items: Vec<T>) -> (Vec<T>, usize) {
        items.sort_by_key(|item| !self.target_names.contains(item.name()));
        let more = items.len().saturating_sub(MAX_NAMES);
        items.truncate(MAX_NAMES);
        (items, more)
    }

    fn tests_among(&self, uses: &[StepUse]) -> rusqlite::Result<FxHashSet<String>> {
        find_test_files(self.db, uses.iter().map(|found| &*found.place.file_path))
    }

    /// The places of each name, in the order of the files.
    fn by_name(&self, uses: &[StepUse]) -> Vec<(String, Vec<Place>)> {
        let mut in_order: Vec<_> = uses.iter().collect();
        in_order.sort_by_key(|found| found.step);
        let mut names: IndexMap<&str, IndexSet<&Place>> = IndexMap::new();
        for found in in_order {
            names.entry(&self.steps[found.step].name).or_default().insert(&found.place);
        }
        let sorted = |(name, places): (&str, IndexSet<&Place>)| {
            let mut places: Vec<_> = places.into_iter().cloned().collect();
            places.sort_by(Place::compare);
            (name.to_owned(), places)
        };
        names.into_iter().map(sorted).collect()
    }

    fn imports_by_name(&self, imports: &[StepUse]) -> Vec<Imports> {
        let describe = |(name, places): (String, Vec<Place>)| Imports {
            name,
            first_import: places[0].to_string(),
            files: places.iter().map(|place| &place.file_path).collect::<FxHashSet<_>>().len(),
        };
        self.by_name(imports).into_iter().map(describe).collect()
    }
}
