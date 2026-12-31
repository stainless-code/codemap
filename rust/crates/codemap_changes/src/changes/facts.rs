use std::cell::OnceCell;
use std::cmp::Reverse;
use std::rc::Rc;

use codemap_commits::{BaseIndex, Changed, ChangedFile};
use codemap_db::rusqlite::{self, Connection};
use codemap_impact::{PackageUpdate, Place};
use codemap_modules::Modules;
use codemap_project::Config;
use codemap_text::{has_go_ending, js};
use indexmap::IndexSet;
use rustc_hash::{FxHashMap, FxHashSet};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::compare::{Change, Changes, Kind, Side, compare_declarations};
use super::declarations::Declaration;
use super::exports::{
    PackageEntries, compare_package_names, find_declarations_of, find_removed_exports_in_use,
};
use super::files::{find_files_without_change, sort_files};
use super::go::{self, AskedMethod, OtherVersion, find_asked_methods, find_other_versions};
use super::lost_uses::find_lost_uses;
use super::may_be_used::{MayBeUsed, Search};
use super::nearest_test::{NearestTests, Packages};
use super::open_aliases::OpenAliases;
use super::package_updates::{UnreadLockfile, find_package_updates};
use super::packages::find_changed_packages;
use super::positions::{Measure, Positions};
use super::still_called::{StillCalled, find_still_called};
use super::unread::Unread;
use super::uses::{FoundUses, Used, find_uses};
use super::{
    ChangedPackage, LostUse, Nearest, PackageNames, Problem, RemovedExport, SettingsOfChange, Uses,
    WithoutCode,
};
use crate::cycles::{GrownCycle, ImportCycle, compare_import_cycles};
use crate::sql::{list, rows};

/// Everything about a change.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "ChangesAnswer")]
pub struct ChangeFacts {
    pub base: BaseCommit,
    pub files: Files,
    pub declarations: Declarations,
    pub changed_settings: Option<Vec<String>>,
    pub package_names: Vec<PackageNames>,
    pub removed_exports_in_use: Vec<RemovedExport>,
    /// Only in Go.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub other_versions: Vec<OtherVersion>,
    /// Only for Go: removed methods that an interface of the project asks for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub asked_methods: Vec<AskedMethod>,
    /// Only in Python.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub still_called: Vec<StillCalled>,
    pub import_cycles: Vec<ImportCycle>,
    pub grown_cycles: Vec<GrownCycle>,
    pub declared_packages: Vec<ChangedPackage>,
    /// Those that a lock file brings in another version.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub package_updates: Vec<PackageUpdate>,
    pub lost_last_use: Vec<LostUse>,
    pub list: Vec<DeclarationFacts>,
    pub left_out: usize,
    pub removed_without_use_outside: Vec<RemovedDeclaration>,
    /// No use of these is known either, but something speaks against it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_but_may_be_used: Vec<MayBeUsed>,
    pub unknown: Unknown,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct BaseCommit {
    /// As it was asked for.
    #[serde(rename = "ref")]
    pub name: String,
    pub commit: String,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "ChangedFiles")]
pub struct Files {
    pub changed: usize,
    pub compared: usize,
    pub tests: usize,
    pub without_changed_declarations: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "DeclarationCounts")]
pub struct Declarations {
    pub changed: usize,
    pub added: usize,
    pub removed: usize,
    pub moved: usize,
    pub only_comments: usize,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct DeclarationFacts {
    pub change: Kind,
    pub name: String,
    pub kind: String,
    pub file_path: String,
    pub line_start: i64,
    pub kind_before: Option<String>,
    pub moved_from: Option<String>,
    pub renamed_from: Option<String>,
    pub signature_changed: bool,
    pub export: ExportChange,
    pub package_entries: Vec<String>,
    pub lines: Measured,
    pub cognitive_complexity: Complexity,
    pub used_in: Uses,
    pub possible_uses: PossibleUses,
    #[serde(default, skip_serializing_if = "Nearest::is_unasked")]
    pub nearest_test: Nearest,
    pub coverage_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub methods: Option<Vec<Self>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportChange {
    Added,
    Kept,
    None,
    Removed,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "MeasuredChange")]
pub struct Measured {
    pub base: Option<i64>,
    pub now: Option<i64>,
    /// How many of the project's functions have a smaller value, in percent.
    pub position_pct: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "ComplexityChange")]
pub struct Complexity {
    #[serde(flatten)]
    pub measured: Measured,
    /// The most complex function, which can be one inside.
    pub base_function: Option<String>,
    pub now_function: Option<String>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct PossibleUses {
    pub count: usize,
    pub first: Vec<Place>,
    /// Imports such as `$lib/api` that lead to no file. The uses are there if they
    /// mean this one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub through_unresolved: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct RemovedDeclaration {
    pub name: String,
    pub file_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub methods: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "UnknownFacts")]
pub struct Unknown {
    pub settings: Option<String>,
    pub not_indexed: Vec<String>,
    pub without_code: Vec<WithoutCode>,
    pub not_parsed: Vec<String>,
    pub not_in_base_index: Vec<String>,
    pub outside_project: usize,
    /// In the changed files.
    pub unresolved_imports: Vec<UnresolvedImport>,
    /// In other files, and they may mean a changed one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub may_import_change: Vec<UnresolvedImport>,
    /// Nobody knows which packages these change.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unread_lockfiles: Vec<UnreadLockfile>,
    pub is_coverage_measured: bool,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct UnresolvedImport {
    pub file_path: String,
    pub source: String,
}

/// `now` is the index of the working tree, and `base` that of the commit it is
/// compared with. Both have to show one moment. No `limit` lists all declarations.
pub(super) fn describe_change(
    config: &Config,
    now: &Connection,
    base: &BaseIndex,
    commit: BaseCommit,
    changed: &Changed,
    settings: SettingsOfChange,
    limit: Option<usize>,
) -> Result<ChangeFacts, Problem> {
    let now = Side::read(now, config.root.clone())?;
    let before = Side::read(&base.db, base.config.root.clone())?;
    let files = &changed.files;
    let paths: IndexSet<String> =
        files.iter().flat_map(|file| [&file.before, &file.after]).flatten().cloned().collect();
    let mut unread = Unread::new(config, now.db, &paths);
    let packages = find_changed_packages(&before, &now, files, &mut unread)?;
    let updates = find_package_updates(&now, &commit.commit, files, &packages)?;
    let manifests = packages.iter().flat_map(|one| &one.package_files).map(|file| &file.file_path);
    let compared: FxHashSet<&str> = manifests.chain(&updates.read).map(String::as_str).collect();
    let sorted = sort_files(&before, &now, files, &compared)?;
    let Changes { changes, only_comments } = compare_declarations(&before, &now, &sorted.compared)?;
    let modules = Modules::new(&config.root, codemap_index::tsconfig(config));
    let aliases = OpenAliases::read(now.db, &modules, &paths)?;
    let ranked = rank(
        &before,
        &now,
        &changes,
        &paths,
        [&OpenAliases::read(before.db, &modules, &paths)?, &aliases],
    )?;
    let removed_in_use = find_removed_exports_in_use(before.db, now.db, &paths)?;
    let settled = find_settled(before.db, &ranked, &removed_in_use, &paths)?;
    let (settled, worth_listing): (Vec<_>, Vec<_>) =
        ranked.iter().enumerate().partition(|(at, _)| settled.contains(at));
    let worth_listing: Vec<&Ranked> = worth_listing.into_iter().map(|(_, ranked)| ranked).collect();
    let (listed, left_out) =
        worth_listing.split_at(limit.unwrap_or(usize::MAX).min(worth_listing.len()));
    let count = |kind: Kind| -> usize {
        let all = changes
            .iter()
            .flat_map(|change| std::iter::once(change).chain(change.methods.iter().flatten()));
        all.filter(|change| change.kind == kind).count()
    };
    let still_called = find_still_called(&now, &changes)?;
    let search = Search {
        config,
        config_before: &base.config,
        before: &before,
        now: &now,
        changed: &paths,
        said: still_called.iter().flat_map(|one| &one.places).collect(),
    };
    let settled = settled.into_iter().map(|(_, one)| (one.declaration(), one.removed()));
    let (removed_without_use_outside, removed_but_may_be_used) = search.sort(settled.collect())?;
    let (import_cycles, grown_cycles) = compare_import_cycles(before.db, now.db, files)?;

    let mut lost_last_use = find_lost_uses(&before, &now, &modules, files, &changes, &mut unread)?;
    // By imports, which says too little about Go.
    lost_last_use.retain(|lost| lost.name.is_none() || !has_go_ending(&lost.file_path));
    lost_last_use.extend(go::find_lost_uses(&before, &now, files)?);

    Ok(ChangeFacts {
        files: Files {
            changed: files.len(),
            compared: sorted.compared.len() + compared.len(),
            tests: sorted.tests,
            without_changed_declarations: find_files_without_change(&sorted.compared, &changes),
        },
        declarations: Declarations {
            changed: count(Kind::Changed),
            added: count(Kind::Added),
            removed: count(Kind::Removed),
            moved: count(Kind::Moved),
            only_comments,
        },
        changed_settings: settings.changed,
        package_names: compare_package_names(before.db, now.db)?,
        removed_exports_in_use: removed_in_use,
        other_versions: find_other_versions(&now, &changes)?,
        asked_methods: find_asked_methods(&before, &now, &changes)?,
        still_called,
        import_cycles,
        grown_cycles,
        lost_last_use,
        list: describe_listed(now.db, config, listed, &paths, &aliases)?,
        left_out: left_out.iter().map(|ranked| 1 + ranked.methods().len()).sum(),
        removed_without_use_outside,
        removed_but_may_be_used,
        unknown: Unknown {
            settings: settings.unknown,
            unresolved_imports: read_unresolved_imports(now.db, &modules, &sorted.compared)?,
            may_import_change: aliases.imports(),
            unread_lockfiles: updates.unread,
            is_coverage_measured: now.db.prepare("SELECT 1 FROM coverage LIMIT 1")?.exists([])?,
            without_code: sorted.without_code,
            not_indexed: sorted.not_indexed,
            not_parsed: sorted.not_parsed,
            not_in_base_index: sorted.not_in_base_index,
            outside_project: changed.outside_project,
        },
        base: commit,
        declared_packages: packages,
        package_updates: updates.updates,
    })
}

struct Ranked {
    change: Change,
    found: FoundUses,
    package_entries: Vec<String>,
    methods: Option<Vec<Self>>,
}

impl Ranked {
    fn declaration(&self) -> &Rc<Declaration> {
        self.change.declaration()
    }

    fn methods(&self) -> &[Self] {
        self.methods.as_deref().unwrap_or_default()
    }

    fn removed(&self) -> RemovedDeclaration {
        let names = |methods: &Vec<Self>| {
            methods.iter().map(|method| method.declaration().name.clone()).collect()
        };
        RemovedDeclaration {
            name: self.declaration().name.clone(),
            file_path: self.declaration().file_path.clone(),
            methods: self.methods.as_ref().map(names),
        }
    }

    fn is_added_without_use_outside(&self) -> bool {
        is_added_without_use_outside(self.change.kind, &self.found.uses, &self.package_entries)
    }
}

/// One line is enough for these.
pub(super) fn is_added_without_use_outside(
    kind: Kind,
    uses: &Uses,
    package_entries: &[String],
) -> bool {
    kind == Kind::Added && uses.files_outside_change == 0 && package_entries.is_empty()
}

impl Used for Declaration {
    fn ids(&self) -> &[i64] {
        &self.ids
    }

    fn name(&self) -> &str {
        &self.name
    }

    fn file_path(&self) -> &str {
        &self.file_path
    }

    fn is_member(&self) -> bool {
        self.is_member
    }

    fn has_line(&self, path: &str, line: u32) -> bool {
        Self::has_line(self, path, i64::from(line))
    }
}

/// The most used first, then those that grew or shrank most.
fn rank(
    before: &Side,
    now: &Side,
    changes: &[Change],
    paths: &IndexSet<String>,
    [aliases_before, aliases_now]: [&OpenAliases; 2],
) -> Result<Vec<Ranked>, Problem> {
    let all: Vec<&Change> = changes
        .iter()
        .flat_map(|change| std::iter::once(change).chain(change.methods.iter().flatten()))
        .collect();
    let mut uses: FxHashMap<*const Declaration, FoundUses> = FxHashMap::default();
    let mut present = Vec::new();
    for (side, is_gone, aliases) in [(before, true, aliases_before), (now, false, aliases_now)] {
        let declarations: Vec<&Rc<Declaration>> = all
            .iter()
            .filter(|change| (change.kind == Kind::Removed) == is_gone)
            .map(|change| change.declaration())
            .collect();
        let used: Vec<&dyn Used> = declarations.iter().map(|one| &***one as &dyn Used).collect();
        let found = find_uses(side, &used, paths, aliases)?;
        uses.extend(declarations.iter().map(|one| Rc::as_ptr(one)).zip(found));
        present = declarations;
    }
    let ids: Vec<i64> = present.iter().flat_map(|declaration| &declaration.ids).copied().collect();
    let entries = PackageEntries::read(now.db, &ids)?;
    let mut ranked: Vec<Ranked> =
        changes.iter().map(|change| rank_one(change, &mut uses, &entries)).collect();
    let grown = |ranked: &Ranked| {
        let lines = |side: &Option<Rc<Declaration>>| side.as_ref().map_or(0, |one| one.lines);
        (lines(&ranked.change.after) - lines(&ranked.change.before)).abs()
    };
    ranked.sort_by(|a, b| {
        let first = |ranked: &Ranked| {
            (
                ranked.is_added_without_use_outside(),
                Reverse(ranked.found.uses.files_outside_change),
                Reverse(grown(ranked)),
            )
        };
        let (one, other) = (a.declaration(), b.declaration());
        first(a)
            .cmp(&first(b))
            .then_with(|| js::compare(&one.file_path, &other.file_path))
            .then(one.line_start.cmp(&other.line_start))
            .then_with(|| js::compare(&one.name, &other.name))
    });
    Ok(ranked)
}

fn rank_one(
    change: &Change,
    uses: &mut FxHashMap<*const Declaration, FoundUses>,
    entries: &PackageEntries,
) -> Ranked {
    let methods = change.methods.as_ref().map(|methods| {
        let mut methods: Vec<Ranked> =
            methods.iter().map(|method| rank_one(method, uses, entries)).collect();
        methods.sort_by_key(|method| {
            let declaration = method.declaration();
            let complexity =
                declaration.most_complex.as_ref().map_or(0, |most| most.cognitive_complexity);
            (Reverse(complexity), Reverse(declaration.lines), declaration.line_start)
        });
        methods
    });
    let after = change.after.as_ref();
    Ranked {
        found: uses.remove(&Rc::as_ptr(change.declaration())).unwrap_or_default(),
        package_entries: after.map_or_else(Vec::new, |after| entries.of(&after.ids)),
        methods,
        change: Change { methods: None, ..change.clone() },
    }
}

/// Removed declarations that nobody outside of the change used: a list of their
/// names is enough.
fn find_settled(
    before: &Connection,
    ranked: &[Ranked],
    removed_in_use: &[RemovedExport],
    paths: &IndexSet<String>,
) -> rusqlite::Result<FxHashSet<usize>> {
    let removed = || ranked.iter().enumerate().filter(|(_, one)| one.change.kind == Kind::Removed);
    let ids: Vec<i64> =
        removed().flat_map(|(_, ranked)| &ranked.declaration().ids).copied().collect();
    let still_imported = find_declarations_of(before, &ids, removed_in_use)?;
    let is_settled = |ranked: &Ranked| {
        let FoundUses { uses, possible_uses, .. } = &ranked.found;
        let of_methods = ranked.methods().iter().flat_map(|method| &method.found.used_directly_in);
        !ranked.declaration().ids.iter().any(|id| still_imported.contains(id))
            && uses
                .test_files
                .iter()
                .chain(uses.places.iter().chain(possible_uses).map(|place| &place.file_path))
                .chain(of_methods)
                .all(|path| paths.contains(path))
    };
    Ok(removed().filter(|(_, ranked)| is_settled(ranked)).map(|(at, _)| at).collect())
}

fn read_unresolved_imports(
    db: &Connection,
    modules: &Modules,
    files: &[&ChangedFile],
) -> rusqlite::Result<Vec<UnresolvedImport>> {
    let mut imports = rows(
        db,
        "SELECT DISTINCT i.file_path, i.source
         FROM json_each(?) wanted CROSS JOIN imports i ON i.file_path = wanted.value
         WHERE i.resolved_path IS NULL
         ORDER BY i.file_path, i.source",
        [list(files.iter().filter_map(|file| file.after.as_ref()))],
        |row| Ok(UnresolvedImport { file_path: row.get(0)?, source: row.get(1)? }),
    )?;
    imports.retain(|import| !modules.is_library(&import.file_path, &import.source));
    Ok(imports)
}

/// What is measured for the listed declarations.
struct Listing<'a> {
    positions: Positions,
    nearest: NearestTests<'a>,
    aliases: &'a OpenAliases,
    coverage: FxHashMap<i64, Option<f64>>,
}

fn describe_listed(
    db: &Connection,
    config: &Config,
    listed: &[&Ranked],
    paths: &IndexSet<String>,
    aliases: &OpenAliases,
) -> rusqlite::Result<Vec<DeclarationFacts>> {
    let ids = listed
        .iter()
        .flat_map(|ranked| std::iter::once(*ranked).chain(ranked.methods()))
        .filter_map(|ranked| ranked.change.after.as_ref())
        .flat_map(|after| &after.ids);
    let modules = OnceCell::new();
    let packages = Packages::new(config, &modules);
    let mut listing = Listing {
        positions: Positions::read(db)?,
        nearest: NearestTests::new(db, packages, paths)?,
        aliases,
        coverage: read_coverage(db, list(ids))?,
    };
    listed.iter().map(|ranked| listing.describe(ranked)).collect()
}

fn read_coverage(db: &Connection, ids: String) -> rusqlite::Result<FxHashMap<i64, Option<f64>>> {
    let coverage = rows(
        db,
        "SELECT s.id, c.coverage_pct
         FROM json_each(?) wanted
         CROSS JOIN symbols s ON s.id = wanted.value
         CROSS JOIN coverage c ON c.file_path = s.file_path
           AND c.name = s.name AND c.line_start = s.line_start",
        [ids],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(coverage.into_iter().collect())
}

impl Listing<'_> {
    fn describe(&mut self, ranked: &Ranked) -> rusqlite::Result<DeclarationFacts> {
        let Ranked { change, found, package_entries, methods } = ranked;
        let Change { before, after, .. } = change;
        let declaration = change.declaration();
        let (before, after) = (before.as_deref(), after.as_deref());
        let nearest_test = match after {
            Some(after) if found.uses.test_files.is_empty() && !is_type(&after.kind) => {
                match self.nearest.of(&after.file_path)? {
                    Some(nearest) => Nearest::Test(nearest),
                    // A test may reach it through one of them.
                    None if self.aliases.may_lead_to(&after.file_path) => Nearest::Unasked,
                    None => Nearest::None,
                }
            }
            _ => Nearest::Unasked,
        };
        let complexity = |side: Option<&Declaration>| {
            side.and_then(|side| side.most_complex.as_ref()).map(|most| most.cognitive_complexity)
        };
        let function = |side: Option<&Declaration>| {
            let most = side?.most_complex.as_ref()?;
            // Its own name can be another one now.
            let is_itself = most.name == side?.name;
            Some(if is_itself { declaration.name.clone() } else { most.name.clone() })
        };
        let lines = after.filter(|after| after.is_function).map(|after| after.lines);
        let positions = &self.positions;
        Ok(DeclarationFacts {
            change: change.kind,
            name: declaration.name.clone(),
            kind: declaration.kind.clone(),
            file_path: declaration.file_path.clone(),
            line_start: declaration.line_start,
            kind_before: before.map(|before| before.kind.clone()),
            moved_from: change.moved_from.clone(),
            renamed_from: change.renamed_from.clone(),
            signature_changed: change.has_other_signature,
            export: match (
                before.is_some_and(|before| before.is_exported),
                after.is_some_and(|after| after.is_exported),
            ) {
                (true, true) => ExportChange::Kept,
                (false, true) => ExportChange::Added,
                (true, false) => ExportChange::Removed,
                (false, false) => ExportChange::None,
            },
            package_entries: package_entries.clone(),
            lines: Measured {
                base: before.map(|before| before.lines),
                now: after.map(|after| after.lines),
                position_pct: positions.of(Measure::Lines, lines),
            },
            cognitive_complexity: Complexity {
                measured: Measured {
                    base: complexity(before),
                    now: complexity(after),
                    position_pct: positions.of(Measure::Complexity, complexity(after)),
                },
                base_function: function(before),
                now_function: function(after),
            },
            used_in: found.uses.clone(),
            possible_uses: PossibleUses {
                count: found.possible_uses.len(),
                first: found.possible_uses.iter().take(3).cloned().collect(),
                through_unresolved: found.open_aliases.iter().cloned().collect(),
            },
            nearest_test,
            coverage_pct: after.and_then(|after| {
                after.ids.iter().find_map(|id| self.coverage.get(id).copied()).flatten()
            }),
            methods: match methods {
                Some(methods) => {
                    Some(methods.iter().map(|one| self.describe(one)).collect::<Result<_, _>>()?)
                }
                None => None,
            },
        })
    }
}

fn is_type(kind: &str) -> bool {
    matches!(kind, "interface" | "namespace" | "type")
}
