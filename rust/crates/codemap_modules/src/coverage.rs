use codemap_text::{js, locale_compare};
use indexmap::IndexMap;
use rusqlite::Connection;
use serde_json::{Value, json};

use crate::libraries::Libraries;
use crate::resolver::Resolver;
use crate::specifier::is_in_node_modules;

/// How many are named, those that fail most often.
const SHOWN: usize = 5;
const KEY: &str = "resolution_coverage";

/// How many imports lead somewhere: the value of `resolution_coverage` in `meta`.
#[derive(Debug, Default)]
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

const IMPORTS: &str = "
    SELECT i.file_path, i.source, i.resolved_path, f.path IS NOT NULL
    FROM imports i LEFT JOIN files f ON f.path = i.resolved_path
    WHERE i.file_path NOT IN (SELECT path FROM structure_only_files)
    ORDER BY i.id";

impl Coverage {
    pub(crate) fn of(
        db: &Connection,
        resolver: &Resolver,
        libraries: &Libraries,
    ) -> rusqlite::Result<Self> {
        let mut coverage = Self::default();
        let (mut unresolved, mut not_indexed) = (IndexMap::new(), IndexMap::new());
        let mut statement = db.prepare(IMPORTS)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let source = row.get_ref(1)?.as_str()?;
            let target = row.get_ref(2)?.as_str_or_null()?;
            coverage.total += 1;
            let is_external = match target {
                Some(target) => is_in_node_modules(target),
                None => libraries.has(resolver, row.get_ref(0)?.as_str()?, source),
            };
            if is_external {
                coverage.external += 1;
            } else if target.is_none() {
                coverage.unresolved += 1;
                *unresolved.entry(source.to_owned()).or_default() += 1;
            } else if row.get(3)? {
                coverage.resolved += 1;
            } else {
                coverage.not_indexed += 1;
                *not_indexed.entry(source.to_owned()).or_default() += 1;
            }
        }
        coverage.top_unresolved = most_frequent(unresolved);
        coverage.top_not_indexed = most_frequent(not_indexed);
        Ok(coverage)
    }

    /// What an earlier run has counted.
    pub(crate) fn stored(db: &Connection) -> rusqlite::Result<Option<Self>> {
        let stored = codemap_db::meta(db, KEY)?;
        let stored = stored.and_then(|text| serde_json::from_str::<Value>(&text).ok());
        Ok(stored.and_then(|stored| {
            let count = |name: &str| u32::try_from(stored.get(name)?.as_u64()?).ok();
            let list = |name: &str| {
                let entries = stored.get(name)?.as_array()?.iter();
                entries
                    .map(|entry| {
                        let specifier = entry.get("specifier")?.as_str()?.to_owned();
                        Some((specifier, u32::try_from(entry.get("count")?.as_u64()?).ok()?))
                    })
                    .collect::<Option<Vec<(String, u32)>>>()
            };
            Some(Self {
                total: count("total")?,
                resolved: count("resolved")?,
                external: count("external")?,
                not_indexed: count("not_indexed")?,
                unresolved: count("unresolved")?,
                top_unresolved: list("top_unresolved")?,
                top_not_indexed: list("top_not_indexed")?,
            })
        }))
    }

    pub(crate) fn store(&self, db: &Connection) -> rusqlite::Result<()> {
        codemap_db::set_meta(db, KEY, &self.json())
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

    fn json(&self) -> String {
        let list = |top: &[(String, u32)]| {
            let entry = |(specifier, count): &(String, u32)| json!({ "specifier": specifier, "count": count });
            top.iter().map(entry).collect::<Value>()
        };
        js::stringify(&json!({
            "total": self.total,
            "resolved": self.resolved,
            "external": self.external,
            "not_indexed": self.not_indexed,
            "unresolved": self.unresolved,
            "unresolved_ratio": self.unresolved_ratio(),
            "top_unresolved": list(&self.top_unresolved),
            "top_not_indexed": list(&self.top_not_indexed),
        }))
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
