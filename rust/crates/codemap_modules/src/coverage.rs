use std::collections::BTreeMap;

use codemap_text::{js, locale_compare};
use indexmap::IndexMap;
use rusqlite::Connection;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::language::Target;
use crate::libraries::Libraries;
use crate::resolver::Resolver;
use crate::specifier::is_in_node_modules;

/// How many are named, those that fail most often.
const SHOWN: usize = 5;
const KEY: &str = "resolution_coverage";
/// The same for each language, by its name, and [`SCRIPTS`] for JavaScript. Only
/// in a project with another language.
pub const BY_LANGUAGE: &str = "resolution_coverage_by_language";
pub const SCRIPTS: &str = "scripts";

/// How many imports lead somewhere: the value of `resolution_coverage` in `meta`.
#[derive(Clone, Debug, Default)]
pub struct Coverage {
    pub total: u32,
    /// They lead to a file of the index.
    pub resolved: u32,
    pub external: u32,
    /// They lead to a file that isn't in the index.
    pub not_indexed: u32,
    /// They lead nowhere.
    pub unresolved: u32,
    /// The most frequent ones, with their number.
    pub top_unresolved: Vec<(String, u32)>,
    pub top_not_indexed: Vec<(String, u32)>,
}

/// Counts the imports of one language, or of all.
#[derive(Default)]
struct Counter {
    coverage: Coverage,
    unresolved: IndexMap<String, u32>,
    not_indexed: IndexMap<String, u32>,
}

enum Leads {
    ToFile,
    ToPackage,
    /// To a file that isn't in the index.
    Outside,
    Nowhere,
}

impl Counter {
    fn add(&mut self, source: &str, leads: &Leads) {
        let Self { coverage, unresolved, not_indexed } = self;
        coverage.total += 1;
        match leads {
            Leads::ToFile => coverage.resolved += 1,
            Leads::ToPackage => coverage.external += 1,
            Leads::Outside => {
                coverage.not_indexed += 1;
                *not_indexed.entry(source.to_owned()).or_default() += 1;
            }
            Leads::Nowhere => {
                coverage.unresolved += 1;
                *unresolved.entry(source.to_owned()).or_default() += 1;
            }
        }
    }

    fn finish(self) -> Coverage {
        let Self { coverage, unresolved, not_indexed } = self;
        Coverage {
            top_unresolved: most_frequent(unresolved),
            top_not_indexed: most_frequent(not_indexed),
            ..coverage
        }
    }
}

/// How many imports lead somewhere.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct ResolutionCoverage {
    total: u32,
    /// They lead to a file of the index.
    resolved: u32,
    /// They lead to a package.
    external: u32,
    /// They lead to a file that isn't in the index.
    not_indexed: u32,
    /// They lead nowhere.
    unresolved: u32,
    /// The share of the imports within the project that lead to no file of the
    /// index.
    unresolved_ratio: f64,
    /// The most frequent ones.
    top_unresolved: Vec<SpecifierCount>,
    top_not_indexed: Vec<SpecifierCount>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
struct SpecifierCount {
    /// As the import names it.
    specifier: String,
    count: u32,
}

impl ResolutionCoverage {
    /// What the last run has counted.
    pub fn stored(db: &Connection) -> rusqlite::Result<Option<Self>> {
        let stored = codemap_db::meta(db, KEY)?;
        Ok(stored.and_then(|text| serde_json::from_str(&text).ok()))
    }
}

const IMPORTS: &str = "
    SELECT i.file_path, i.source, i.resolved_path, f.path IS NOT NULL
    FROM imports i LEFT JOIN files f ON f.path = i.resolved_path
    WHERE i.kind <> 'given' AND i.file_path NOT IN (SELECT path FROM structure_only_files)
    ORDER BY i.id";

impl Coverage {
    /// Counts, and stores what it finds.
    pub(crate) fn count(
        db: &Connection,
        resolver: &Resolver,
        libraries: &Libraries,
    ) -> rusqlite::Result<Self> {
        let mut all = Counter::default();
        let mut by_language: BTreeMap<&str, Counter> = BTreeMap::new();
        let mut statement = db.prepare(IMPORTS)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let (file, source) = (row.get_ref(0)?.as_str()?, row.get_ref(1)?.as_str()?);
            let target = row.get_ref(2)?.as_str_or_null()?;
            let language = resolver.language_of(file);
            let language = language.map_or(SCRIPTS, |modules| modules.language().name);
            let leads = match target {
                Some(target) if is_in_node_modules(target) => Leads::ToPackage,
                Some(_) if row.get(3)? => Leads::ToFile,
                Some(_) => Leads::Outside,
                None => match resolver.target_in_language(file, source) {
                    // It is there, and there is no file to lead to.
                    Some(Target::Folder) => continue,
                    Some(Target::Package | Target::StandardLibrary) => Leads::ToPackage,
                    None if libraries.has(resolver, file, source) => Leads::ToPackage,
                    _ => Leads::Nowhere,
                },
            };
            all.add(source, &leads);
            by_language.entry(language).or_default().add(source, &leads);
        }
        let all = all.finish();
        codemap_db::set_meta(db, KEY, &js::stringify(&all.for_storage()))?;
        if by_language.keys().any(|&language| language != SCRIPTS) {
            let by_language: BTreeMap<&str, ResolutionCoverage> = by_language
                .into_iter()
                .map(|(language, counter)| (language, counter.finish().for_storage()))
                .collect();
            codemap_db::set_meta(db, BY_LANGUAGE, &js::stringify(&by_language))?;
        } else {
            codemap_db::remove_meta(db, BY_LANGUAGE)?;
        }
        Ok(all)
    }

    /// What an earlier run has counted.
    pub(crate) fn stored(db: &Connection) -> rusqlite::Result<Option<Self>> {
        let list = |top: Vec<SpecifierCount>| {
            top.into_iter().map(|SpecifierCount { specifier, count }| (specifier, count)).collect()
        };
        Ok(ResolutionCoverage::stored(db)?.map(|stored| Self {
            total: stored.total,
            resolved: stored.resolved,
            external: stored.external,
            not_indexed: stored.not_indexed,
            unresolved: stored.unresolved,
            top_unresolved: list(stored.top_unresolved),
            top_not_indexed: list(stored.top_not_indexed),
        }))
    }

    /// The share of the imports within the project that lead to no file of the
    /// index, with three digits.
    pub fn unresolved_ratio(&self) -> f64 {
        let missing = self.unresolved + self.not_indexed;
        let own = self.resolved + missing;
        if own == 0 {
            return 0.0;
        }
        (f64::from(missing) / f64::from(own) * 1000.0).round() / 1000.0
    }

    fn for_storage(&self) -> ResolutionCoverage {
        let list = |top: &[(String, u32)]| {
            let entry = |(specifier, count): &(String, u32)| SpecifierCount {
                specifier: specifier.clone(),
                count: *count,
            };
            top.iter().map(entry).collect()
        };
        ResolutionCoverage {
            total: self.total,
            resolved: self.resolved,
            external: self.external,
            not_indexed: self.not_indexed,
            unresolved: self.unresolved,
            unresolved_ratio: self.unresolved_ratio(),
            top_unresolved: list(&self.top_unresolved),
            top_not_indexed: list(&self.top_not_indexed),
        }
    }
}

/// The first few, each with its number.
pub fn most_frequent(counts: IndexMap<String, u32>) -> Vec<(String, u32)> {
    let mut counts: Vec<_> = counts.into_iter().collect();
    counts.sort_by(|(a, a_count), (b, b_count)| {
        b_count.cmp(a_count).then_with(|| locale_compare(a, b))
    });
    counts.truncate(SHOWN);
    counts
}
