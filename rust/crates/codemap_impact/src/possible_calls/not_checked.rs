use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

use super::importables::{
    Importable, find_conditional_imports, find_imports_in_components, find_imports_to_no_file,
};
use super::places::name_places;
use super::{OutsideCaller, StepUse, WalkStep};
use crate::open_importers::OpenImporters;
use crate::place::Place;
use crate::sql::is_false;
use crate::sql::is_zero;
use crate::test_files::find_test_files;

const MAX_NAMES: usize = 3;

/// Where a caller could hide, each list with the names of the target first.
#[derive(Clone, Debug, Default, JsonSchema, Serialize)]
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
    pub in_unnamed_objects: Vec<ModulePassedOn>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_in_unnamed_objects: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub taken_from_unknown_files: Vec<ModulePassedOn>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_taken_from_unknown_files: usize,
    /// Lines with a text that may be the name of the target, as in `getattr(part, "save")`
    /// or `f"on_{event}"`. Only in Python.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub asked_by_name: Vec<ModulePassedOn>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub outside_callers: Vec<OutsideCaller>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_outside_callers: usize,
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
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub conditional_imports: Vec<ConditionalImports>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_conditional_imports: usize,
}

/// `.save` on something whose type nobody knows.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct SameName {
    pub name: String,
    pub uses: usize,
    #[serde(skip_serializing_if = "is_false")]
    pub more_uses: bool,
    /// Only for a few.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub places: Vec<String>,
}

/// The function itself is handed on.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct PassedOn {
    pub name: String,
    #[serde(skip_serializing_if = "is_false")]
    pub only_tests: bool,
    pub first_use: String,
    pub uses: usize,
}

/// Places where something gets the function together with others: its file, or
/// the object that holds it.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct ModulePassedOn {
    pub name: String,
    #[serde(skip_serializing_if = "is_false")]
    pub only_tests: bool,
    pub uses: usize,
    pub places: Vec<String>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_uses: usize,
}

impl ModulePassedOn {
    /// `places` are in order, and there is at least one.
    pub(crate) fn of(name: String, only_tests: bool, places: &[Place]) -> Self {
        let (named, more_uses) = name_places(places.iter());
        Self { name, only_tests, uses: places.len(), places: named, more_uses }
    }
}

/// A function that makes the function.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct Creator {
    pub name: String,
    #[serde(flatten)]
    pub place: Place,
}

/// What a class below has in place of the member.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct OwnVersion {
    pub name: String,
    #[serde(flatten)]
    pub place: Place,
    pub calls: usize,
    pub first_call: String,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "UncheckedImports")]
pub struct Imports {
    pub name: String,
    pub first_import: String,
    pub files: usize,
}

impl NotChecked {
    /// For a question about who imports a file.
    pub(crate) fn of_file(open: OpenImporters) -> Self {
        let first_import = format!("{}:{}", open.first.file_path, open.first.line_start);
        let imports = Imports { name: open.file, first_import, files: open.files };
        Self { imports_to_no_file: vec![imports], ..Self::default() }
    }
}

/// Imports that lead to the file only under a condition of a `package.json`.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct ConditionalImports {
    pub name: String,
    /// Such as `browser`.
    pub condition: String,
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
named!(
    SameName,
    PassedOn,
    ModulePassedOn,
    OutsideCaller,
    Creator,
    OwnVersion,
    Imports,
    ConditionalImports
);

/// Puts together what goes into the answer.
pub(super) struct List<'a> {
    db: &'a Connection,
    steps: &'a [WalkStep],
    target_names: FxHashSet<&'a str>,
    found: NotChecked,
}

impl<'a> List<'a> {
    pub(super) fn new(
        db: &'a Connection,
        steps: &'a [WalkStep],
        target_names: FxHashSet<&'a str>,
    ) -> Self {
        Self { db, steps, target_names, found: NotChecked::default() }
    }

    pub(super) fn finish(self) -> Option<NotChecked> {
        (!self.is_empty()).then_some(self.found)
    }

    pub(super) fn is_empty(&self) -> bool {
        let found = &self.found;
        found.same_name.is_empty()
            && found.passed_on.is_empty()
            && found.module_passed_on.is_empty()
            && found.in_unnamed_objects.is_empty()
            && found.taken_from_unknown_files.is_empty()
            && found.asked_by_name.is_empty()
            && found.outside_callers.is_empty()
            && found.creators.is_empty()
            && found.own_versions.is_empty()
            && found.in_components.is_empty()
            && found.imports_to_no_file.is_empty()
            && found.conditional_imports.is_empty()
    }

    pub(super) fn same_name(&mut self, items: Vec<SameName>) {
        (self.found.same_name, self.found.more_same_name) = self.first_of(items);
    }

    pub(super) fn outside_callers(&mut self, items: Vec<OutsideCaller>) {
        (self.found.outside_callers, self.found.more_outside_callers) = self.first_of(items);
    }

    pub(super) fn asked_by_name(&mut self, item: Option<ModulePassedOn>) {
        self.found.asked_by_name.extend(item);
    }

    pub(super) fn creators(&mut self, items: Vec<Creator>) {
        (self.found.creators, self.found.more_creators) = self.first_of(items);
    }

    pub(super) fn own_versions(&mut self, items: Vec<OwnVersion>) {
        (self.found.own_versions, self.found.more_own_versions) = self.first_of(items);
    }

    pub(super) fn passed_on(&mut self, uses: &[StepUse]) -> rusqlite::Result<()> {
        let tests = self.tests_among(uses)?;
        let items = self.by_name(uses).into_iter().map(|(name, places)| PassedOn {
            name,
            only_tests: places.iter().all(|place| tests.contains(&place.file_path)),
            first_use: places[0].to_string(),
            uses: places.len(),
        });
        (self.found.passed_on, self.found.more_passed_on) = self.first_of(items.collect());
        Ok(())
    }

    pub(super) fn module_passed_on(&mut self, uses: &[StepUse]) -> rusqlite::Result<()> {
        (self.found.module_passed_on, self.found.more_module_passed_on) = self.places_of(uses)?;
        Ok(())
    }

    pub(super) fn in_unnamed_objects(&mut self, uses: &[StepUse]) -> rusqlite::Result<()> {
        (self.found.in_unnamed_objects, self.found.more_in_unnamed_objects) =
            self.places_of(uses)?;
        Ok(())
    }

    pub(super) fn taken_from_unknown_files(&mut self, uses: &[StepUse]) -> rusqlite::Result<()> {
        (self.found.taken_from_unknown_files, self.found.more_taken_from_unknown_files) =
            self.places_of(uses)?;
        Ok(())
    }

    fn places_of(&self, uses: &[StepUse]) -> rusqlite::Result<(Vec<ModulePassedOn>, usize)> {
        let tests = self.tests_among(uses)?;
        let items = self.by_name(uses).into_iter().map(|(name, places)| {
            let only_tests = places.iter().all(|place| tests.contains(&place.file_path));
            ModulePassedOn::of(name, only_tests, &places)
        });
        Ok(self.first_of(items.collect()))
    }

    /// Those behind which codemap sees no use. With `with_types`, also those that
    /// only a type needs.
    pub(super) fn unread_imports(
        &mut self,
        importables: &[Importable],
        with_types: bool,
    ) -> rusqlite::Result<()> {
        let in_components = find_imports_in_components(self.db, importables)?;
        (self.found.in_components, self.found.more_in_components) =
            self.first_of(self.imports_by_name(&in_components));
        let to_no_file = find_imports_to_no_file(self.db, importables, with_types)?;
        (self.found.imports_to_no_file, self.found.more_imports_to_no_file) =
            self.first_of(self.imports_by_name(&to_no_file));
        self.conditional_imports(find_conditional_imports(self.db, importables)?);
        Ok(())
    }

    fn conditional_imports(&mut self, imports: Vec<(String, StepUse)>) {
        let mut by_condition: IndexMap<String, Vec<StepUse>> = IndexMap::new();
        for (condition, import) in imports {
            by_condition.entry(condition).or_default().push(import);
        }
        let mut items = Vec::new();
        for (condition, imports) in by_condition {
            items.extend(self.imports_by_name(&imports).into_iter().map(|found| {
                let Imports { name, first_import, files } = found;
                ConditionalImports { name, condition: condition.clone(), first_import, files }
            }));
        }
        (self.found.conditional_imports, self.found.more_conditional_imports) =
            self.first_of(items);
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
