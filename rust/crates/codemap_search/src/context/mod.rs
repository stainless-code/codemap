//! `context`: what the project is, what the index holds, and where to start.

mod intent;

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{SCHEMA_VERSION, meta};
use codemap_index::{Freshness, Indexed, Place, SymbolReader};
use codemap_modules::ResolutionCoverage;
use codemap_project::Config;
use codemap_recipes::{ALIASES, Recipe};
use codemap_text::js;
use schemars::JsonSchema;
use serde::Serialize;

use intent::{EXPLORE, Intent};

#[derive(Clone, Debug, Default)]
pub struct Request {
    /// Only the project, the recipes and the state of the index.
    pub is_compact: bool,
    /// What somebody wants to do.
    pub intent: Option<String>,
    /// The first line of each symbol that is shown.
    pub has_snippets: bool,
    pub has_map: bool,
}

/// What the answer needs besides the index.
#[derive(Debug)]
pub struct Setting<'a> {
    pub config: &'a Config,
    /// Of codemap.
    pub version: &'a str,
    pub recipes: &'a [Recipe],
    /// From opening the index.
    pub freshness: Option<Freshness>,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "ContextAnswer")]
pub struct Answer {
    codemap: Version,
    project: About,
    recipes: Vec<RecipeLine>,
    resolution_coverage: Option<ResolutionCoverage>,
    index_freshness: Freshness,
    #[serde(skip_serializing_if = "Option::is_none")]
    sample_markers: Option<Vec<Marker>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_here: Option<Start>,
    #[serde(skip_serializing_if = "Option::is_none")]
    codebase_map: Option<Map>,
    #[serde(skip_serializing_if = "Option::is_none")]
    map_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    intent: Option<Task>,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "CodemapVersion")]
struct Version {
    cli_version: String,
    schema_version: u32,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "ProjectFacts")]
struct About {
    root: String,
    file_count: u32,
    last_indexed_commit: Option<String>,
    languages: Vec<Language>,
}

#[derive(Debug, JsonSchema, Serialize)]
struct Language {
    language: String,
    files: u32,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "RecipeTitle")]
struct RecipeLine {
    id: String,
    description: String,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "SampleMarker")]
struct Marker {
    file_path: String,
    line_number: u32,
    kind: String,
    content: String,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "StartHere")]
struct Start {
    classified_as: &'static str,
    hint: &'static str,
    index_summary: Summary,
    recipes: Vec<Starter>,
    hub_leaders: Vec<Hub>,
    #[serde(skip_serializing_if = "Option::is_none")]
    churn_hint: Option<String>,
}

#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
#[schemars(rename = "IndexSummary")]
struct Summary {
    files: u32,
    symbols: u32,
    imports: u32,
    components: u32,
    dependencies: u32,
    file_churn: u32,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "StarterRecipe")]
struct Starter {
    id: String,
    description: String,
    /// The MCP tool that runs it.
    tool: &'static str,
}

/// A file that many others import.
#[derive(Debug, JsonSchema, Serialize)]
struct Hub {
    file_path: String,
    fan_in: u32,
    signatures: Vec<HubSymbol>,
}

#[derive(Debug, JsonSchema, Serialize)]
struct HubSymbol {
    name: String,
    kind: String,
    signature: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    snippet: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    missing: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    stale: bool,
    /// Why there is no snippet: the file has changed, and nobody can say where
    /// this is now.
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "CodebaseMap")]
struct Map {
    hub_paths: Vec<String>,
    cli_entry_hints: Vec<EntryHint>,
}

#[derive(Debug, JsonSchema, Serialize)]
struct EntryHint {
    surface: &'static str,
    id: &'static str,
    maps_to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<&'static str>,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "Intent")]
struct Task {
    input: String,
    classified_as: &'static str,
    matched_recipes: &'static [&'static str],
    hint: &'static str,
}

/// How much is shown. The larger the project, the less.
struct Budget {
    hubs: u32,
    signatures: u32,
    signature_units: u32,
    markers: u32,
}

impl Budget {
    const fn of(files: u32) -> Self {
        match files {
            0..=500 => Self { hubs: 5, signatures: 3, signature_units: 120, markers: 20 },
            501..=5000 => Self { hubs: 3, signatures: 2, signature_units: 80, markers: 15 },
            _ => Self { hubs: 2, signatures: 1, signature_units: 60, markers: 10 },
        }
    }
}

pub fn answer(
    db: &Connection,
    setting: Setting<'_>,
    request: &Request,
) -> rusqlite::Result<Answer> {
    let Setting { config, version, recipes, freshness } = setting;
    let summary = Summary::read(db)?;
    let last_indexed_commit = meta(db, "last_indexed_commit")?;
    let freshness = checked(db, config, freshness)?;
    let input = request.intent.as_deref().map(js::trim).filter(|intent| !intent.is_empty());
    let intent = input.map(Intent::of);
    let schema_version = SCHEMA_VERSION.trim_ascii().parse().expect("a number");
    let mut answer = Answer {
        codemap: Version { cli_version: version.to_owned(), schema_version },
        project: About {
            root: config.root.to_string_lossy().into_owned(),
            file_count: summary.files,
            last_indexed_commit,
            languages: languages(db)?,
        },
        recipes: recipes
            .iter()
            .map(|one| RecipeLine { id: one.id.clone(), description: one.title().to_owned() })
            .collect(),
        resolution_coverage: freshness.resolution_coverage.clone(),
        index_freshness: freshness,
        sample_markers: None,
        start_here: None,
        codebase_map: None,
        map_id: None,
        intent: input.zip(intent).map(|(input, intent)| Task {
            input: input.to_owned(),
            classified_as: intent.name,
            matched_recipes: intent.recipes,
            hint: intent.hint,
        }),
    };
    if request.is_compact {
        return Ok(answer);
    }
    let budget = Budget::of(summary.files);
    let is_debugging = intent.is_some_and(|intent| intent.name == "debug");
    answer.sample_markers = Some(markers(db, is_debugging, budget.markers)?);
    let hubs = hubs(db, config, &budget, request.has_snippets)?;
    let hub_paths: Vec<String> = hubs.iter().map(|hub| hub.file_path.clone()).collect();
    let shown = intent.unwrap_or_else(|| Intent::of(EXPLORE));
    answer.start_here = Some(Start {
        classified_as: if intent.is_some() { shown.name } else { "default" },
        hint: shown.hint,
        index_summary: summary,
        recipes: starters(shown, recipes),
        hub_leaders: hubs,
        churn_hint: if summary.file_churn == 0 { Some(why_no_churn(db)?) } else { None },
    });
    if request.has_map {
        answer.map_id = Some(map_id(&hub_paths, &answer.project, summary, schema_version));
        answer.codebase_map = Some(Map { hub_paths, cli_entry_hints: entry_hints() });
    }
    Ok(answer)
}

/// With a look at the files. The answer itself brought the index up to date, so
/// that isn't in it.
fn checked(
    db: &Connection,
    config: &Config,
    opened: Option<Freshness>,
) -> rusqlite::Result<Freshness> {
    let is_current = opened.as_ref().is_none_or(|freshness| freshness.auto_indexed.is_some());
    let mut freshness = opened.map_or_else(|| Freshness::read(db, config), Ok)?;
    freshness.auto_indexed = None;
    if freshness.last_indexed_commit.is_none() {
        freshness.disk_ahead_of_index = Some(true);
        freshness.unindexed_change_count = None;
        freshness.history_incompatible = Some(false);
    } else if is_current {
        freshness.disk_ahead_of_index = Some(false);
        freshness.unindexed_change_count = Some(0);
        freshness.history_incompatible = Some(false);
    } else {
        freshness.count_changes(db, config)?;
    }
    freshness.warn();
    Ok(freshness)
}

impl Summary {
    fn read(db: &Connection) -> rusqlite::Result<Self> {
        let sql = "SELECT
             (SELECT COUNT(*) FROM files),
             (SELECT COUNT(*) FROM symbols),
             (SELECT COUNT(*) FROM imports),
             (SELECT COUNT(*) FROM components),
             (SELECT COUNT(*) FROM dependencies),
             (SELECT COUNT(*) FROM file_churn)";
        db.query_row(sql, [], |row| {
            Ok(Self {
                files: row.get(0)?,
                symbols: row.get(1)?,
                imports: row.get(2)?,
                components: row.get(3)?,
                dependencies: row.get(4)?,
                file_churn: row.get(5)?,
            })
        })
    }
}

fn languages(db: &Connection) -> rusqlite::Result<Vec<Language>> {
    let sql = "SELECT language, COUNT(*) AS files FROM files
               GROUP BY language ORDER BY files DESC, language ASC";
    let read = |row: &rusqlite::Row<'_>| Ok(Language { language: row.get(0)?, files: row.get(1)? });
    db.prepare(sql)?.query_map([], read)?.collect()
}

fn markers(db: &Connection, is_debugging: bool, limit: u32) -> rusqlite::Result<Vec<Marker>> {
    let sql = if is_debugging {
        "SELECT file_path, line_number, kind, content FROM markers
         WHERE kind IN ('FIXME', 'TODO', 'HACK', 'BUG')
         ORDER BY CASE kind WHEN 'FIXME' THEN 0 WHEN 'BUG' THEN 1 WHEN 'TODO' THEN 2 ELSE 3 END,
                  file_path, line_number
         LIMIT ?"
    } else {
        "SELECT file_path, line_number, kind, content FROM markers
         ORDER BY file_path, line_number LIMIT ?"
    };
    let read = |row: &rusqlite::Row<'_>| {
        Ok(Marker {
            file_path: row.get(0)?,
            line_number: row.get(1)?,
            kind: row.get(2)?,
            content: row.get(3)?,
        })
    };
    db.prepare(sql)?.query_map([limit], read)?.collect()
}

fn hubs(
    db: &Connection,
    config: &Config,
    budget: &Budget,
    has_snippets: bool,
) -> rusqlite::Result<Vec<Hub>> {
    let sql = "SELECT to_path, COUNT(*) AS fan_in FROM dependencies
               GROUP BY to_path ORDER BY fan_in DESC, to_path LIMIT ?";
    let found: Vec<(String, u32)> = db
        .prepare(sql)?
        .query_map([budget.hubs], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let mut reader = has_snippets.then(|| SymbolReader::new(db, &config.root));
    let mut hubs = Vec::new();
    for (file_path, fan_in) in found {
        let signatures = signatures(db, &file_path, budget, reader.as_mut())?;
        hubs.push(Hub { file_path, fan_in, signatures });
    }
    Ok(hubs)
}

fn signatures(
    db: &Connection,
    path: &str,
    budget: &Budget,
    mut reader: Option<&mut SymbolReader<'_>>,
) -> rusqlite::Result<Vec<HubSymbol>> {
    let sql = "SELECT name, kind, signature, parent_name, line_start, line_end, name_line,
                name_column_start, name_column_end
         FROM symbols
         WHERE file_path = ? AND is_exported = 1
         ORDER BY CASE kind WHEN 'function' THEN 0 WHEN 'class' THEN 1 WHEN 'interface' THEN 2
                            WHEN 'type' THEN 3 ELSE 4 END,
                  line_start
         LIMIT ?";
    let found: Vec<(HubSymbol, Option<String>, Place)> = db
        .prepare_cached(sql)?
        .query_map((path, budget.signatures), |row| {
            let signature: String = row.get(2)?;
            let signature = HubSymbol {
                name: row.get(0)?,
                kind: row.get(1)?,
                signature: cut(&signature, budget.signature_units),
                snippet: None,
                missing: false,
                stale: false,
                note: None,
            };
            let place = Place {
                line_start: row.get(4)?,
                line_end: row.get(5)?,
                name_line: row.get(6)?,
                name_column_start: row.get(7)?,
                name_column_end: row.get(8)?,
            };
            Ok((signature, row.get(3)?, place))
        })?
        .collect::<Result<_, _>>()?;
    let mut signatures = Vec::new();
    for (mut signature, parent, place) in found {
        if let Some(reader) = &mut reader {
            let code = reader.read(&Indexed {
                file: path,
                name: &signature.name,
                kind: &signature.kind,
                parent: parent.as_deref(),
                place,
            })?;
            let line = code.text.as_ref().and_then(|text| text.split('\n').next());
            signature.snippet = line.map(|line| cut(line, budget.signature_units));
            signature.missing = code.is_missing;
            signature.stale = code.is_stale && !code.is_missing;
            signature.note = code.note;
        }
        signatures.push(signature);
    }
    Ok(signatures)
}

fn cut(text: &str, units: u32) -> String {
    if js::utf16_len(text) <= units {
        return text.to_owned();
    }
    js::first_units(text, units - 1) + "…"
}

const MOST_STARTERS: usize = 4;

fn starters(intent: &Intent, recipes: &[Recipe]) -> Vec<Starter> {
    let known = intent.recipes.iter().filter_map(|id| recipes.iter().find(|one| one.id == *id));
    let starter = |recipe: &Recipe| Starter {
        id: recipe.id.clone(),
        description: recipe.title().to_owned(),
        tool: "query_recipe",
    };
    known.take(MOST_STARTERS).map(starter).collect()
}

const LOAD_HISTORY: &str =
    r#"load the history from a JSON file with "churn": { "file": "<path>" } in the Codemap config"#;

fn why_no_churn(db: &Connection) -> rusqlite::Result<String> {
    let settings = meta(db, "churn_config_fingerprint")?.unwrap_or_default();
    // What the clone has of the history.
    Ok(if settings.rsplit('|').next() == Some("commits") {
        format!(
            "This clone lacks the file lists of old commits, so Codemap didn't read the Git history and this answer says nothing about changes. To read it, complete the clone with `git config --unset remote.origin.partialclonefilter` and `git fetch --refetch`, then run `codemap --full`. Or {LOAD_HISTORY}."
        )
    } else {
        format!(
            "file_churn is empty — run `codemap` in a Git repository, or {LOAD_HISTORY}, before `churn-complexity`."
        )
    })
}

/// Changes when the map does.
fn map_id(hub_paths: &[String], project: &About, summary: Summary, schema_version: u32) -> String {
    #[derive(Serialize)]
    struct Known<'a> {
        hub_paths: Vec<&'a String>,
        index_summary: Summary,
        schema_version: u32,
        file_count: u32,
        last_indexed_commit: &'a Option<String>,
    }
    let mut hub_paths: Vec<_> = hub_paths.iter().collect();
    hub_paths.sort_unstable_by(|a, b| js::compare(a, b));
    let known = Known {
        hub_paths,
        index_summary: summary,
        schema_version,
        file_count: project.file_count,
        last_indexed_commit: &project.last_indexed_commit,
    };
    let known = serde_json::to_string(&known).expect("only texts and numbers");
    codemap_text::hash(&known)[..16].to_owned()
}

fn entry_hints() -> Vec<EntryHint> {
    let commands = ALIASES.iter().map(|(alias, recipe)| EntryHint {
        surface: "cli",
        id: alias,
        maps_to: format!("query --recipe {}", recipe.join(" ")),
        note: None,
    });
    let tools = [
        ("context", "session bootstrap; map_id + cli_entry_hints"),
        ("show", "exact symbol lookup"),
        ("query_recipe", "bundled SQL recipes"),
        ("trace", "call path + snippets"),
        ("explore", "symbols with source, callers and callees"),
    ];
    let tools = tools.into_iter().map(|(tool, note)| EntryHint {
        surface: "mcp",
        id: tool,
        maps_to: tool.to_owned(),
        note: Some(note),
    });
    commands.chain(tools).collect()
}
