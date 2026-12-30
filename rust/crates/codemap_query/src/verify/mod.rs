//! `codemap verify`: whether what somebody cites from a surface is still true.
//! It asks the same question again and compares the names of the rows.

mod citations;
mod recorded;

pub use citations::{Citations, is_signal_id};
use codemap_db::rusqlite::Connection;
use codemap_project::Config;
use codemap_recipes::{Catalog, Recipe, Resolved};
pub use recorded::Surface;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

use crate::Question;
use crate::row_key::row_key;
use crate::signals::{Asked, FileHashes, SURFACE_VERSION, evidence_hash};

const AGAIN: &str = "Regenerate it with `codemap query --surface`.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Valid,
    /// The row is still there, but it or its files say something else.
    Stale,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum WhyUnknown {
    Malformed,
    NotInSurface,
    /// The query doesn't return the row any more.
    Missing,
}

#[derive(Debug, Serialize)]
pub struct Verified {
    pub signal_id: String,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<WhyUnknown>,
    /// Nothing if the surface doesn't have the row.
    #[serde(flatten)]
    pub row: Option<CitedRow>,
    /// Where it is cited.
    pub sources: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct CitedRow {
    pub recipe_id: Option<String>,
    pub row_key: String,
}

#[derive(Debug, Default, Serialize)]
pub struct Counts {
    pub total: usize,
    pub valid: usize,
    pub stale: usize,
    pub unknown: usize,
}

#[derive(Debug, Serialize)]
pub struct Report {
    /// How the surface is called.
    pub surface: String,
    pub surface_version: u32,
    /// Whether all citations are valid.
    pub ok: bool,
    pub counts: Counts,
    pub citations: Vec<Verified>,
}

/// The hashes of the rows by their name. Several rows can have the same name.
type Evidence = BTreeMap<String, Vec<String>>;

pub fn verify(
    surface: &Surface,
    called: &str,
    citations: Citations,
    catalog: &Catalog,
    db: &Connection,
    config: &Config,
) -> Result<Report, String> {
    let recipe = surface.recipe_id.as_ref().and_then(|id| catalog.find(id));
    let values = values_for(surface, recipe.as_ref())?;
    let now = ask_again(surface, recipe.as_ref(), &values, db, config).map_err(|reason| {
        format!("codemap verify: re-running the surface's recipe failed: {reason}")
    })?;
    let recorded = surface.evidence();
    let mut counts = Counts::default();
    let citations: Vec<Verified> = citations
        .into_iter()
        .map(|(signal_id, sources)| {
            let recorded = recorded.get(&*signal_id);
            let (status, reason) = match (recorded, now.get(&signal_id)) {
                _ if !is_signal_id(&signal_id) => (Status::Unknown, Some(WhyUnknown::Malformed)),
                (None, _) => (Status::Unknown, Some(WhyUnknown::NotInSurface)),
                (Some(_), None) => (Status::Unknown, Some(WhyUnknown::Missing)),
                (Some((_, then)), Some(now)) if then == now => (Status::Valid, None),
                _ => (Status::Stale, None),
            };
            counts.total += 1;
            *match status {
                Status::Valid => &mut counts.valid,
                Status::Stale => &mut counts.stale,
                Status::Unknown => &mut counts.unknown,
            } += 1;
            let row = recorded.filter(|_| reason != Some(WhyUnknown::Malformed));
            let row = row.map(|(row_key, _)| CitedRow {
                recipe_id: surface.recipe_id.clone(),
                row_key: (*row_key).to_owned(),
            });
            Verified { signal_id, status, reason, row, sources }
        })
        .collect();
    Ok(Report {
        surface: called.to_owned(),
        surface_version: SURFACE_VERSION,
        ok: counts.valid == counts.total,
        counts,
        citations,
    })
}

fn ask_again(
    surface: &Surface,
    recipe: Option<&Recipe>,
    values: &Resolved,
    db: &Connection,
    config: &Config,
) -> Result<Evidence, String> {
    let question = Question { sql: &surface.sql, recipe, values: &values.0, changed_files: None };
    let asked =
        Asked { recipe: surface.recipe_id.as_deref(), sql: &surface.sql, params: &surface.params };
    let mut files = FileHashes::new(db);
    let mut evidence = Evidence::new();
    for row in question.rows(db, config)?.to_objects() {
        let id = asked.signal_id(&row_key(&row, surface.identity.as_ref())?);
        let hash = evidence_hash(&row, &mut files).map_err(|error| codemap_db::message(&error))?;
        evidence.entry(id).or_default().push(hash);
    }
    for hashes in evidence.values_mut() {
        hashes.sort_unstable();
    }
    Ok(evidence)
}

/// The values for the recorded SQL. The recipe may have its parameters in
/// another order now.
fn values_for(surface: &Surface, recipe: Option<&Recipe>) -> Result<Resolved, String> {
    let refuse = |reason: String| Err(format!("codemap verify: {reason} {AGAIN}"));
    let given = || surface.params.keys().map(String::as_str).collect::<Vec<_>>().join(", ");
    let Some(id) = &surface.recipe_id else {
        if surface.params.is_empty() {
            return Ok(Resolved(Vec::new()));
        }
        return refuse(format!(
            "the surface records params ({}) for ad-hoc SQL, which has no declared params to bind them to.",
            given()
        ));
    };
    let Some(recipe) = recipe.filter(|recipe| !recipe.params().is_empty()) else {
        if surface.params.is_empty() {
            return Ok(Resolved(Vec::new()));
        }
        return refuse(format!(
            "recipe \"{id}\" is not available (or declares no params), so the surface's params ({}) cannot be bound.",
            given()
        ));
    };
    let names: Vec<&str> = recipe.params().iter().map(|param| &*param.name).collect();
    let recipe = match &surface.param_order {
        Some(order) => match in_order(recipe, order) {
            Some(recipe) => recipe,
            None => {
                return refuse(format!(
                    "the surface's recorded parameter order ({}) does not match recipe \"{id}\"'s declared params ({}), so the recorded statement cannot be bound safely.",
                    Value::from(order.as_slice()),
                    names.join(", ")
                ));
            }
        },
        None if names.len() == 1 => recipe.clone(),
        None => {
            return refuse(format!(
                "the surface does not record a parameter order for recipe \"{id}\", which declares {} params ({}), so the recorded statement cannot be rebound safely (its placeholder order is unknown).",
                names.len(),
                names.join(", ")
            ));
        }
    };
    recipe.resolve(&surface.params, None).map_err(|problem| {
        format!("codemap verify: the surface's params do not match recipe \"{id}\": {problem}")
    })
}

/// Nothing if `order` doesn't have the same parameters.
fn in_order(recipe: &Recipe, order: &[String]) -> Option<Recipe> {
    let mut left = recipe.params().to_vec();
    let mut params = Vec::new();
    for name in order {
        params.push(left.remove(left.iter().position(|param| param.name == *name)?));
    }
    left.is_empty().then(|| Recipe { params: Some(params), ..recipe.clone() })
}
