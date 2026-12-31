//! The list of all answers that are JSON.

use codemap_answers::{ErrorAnswer, RowSchema, VersionAnswer};
use codemap_changes::changes::ChangeFacts;
use codemap_changes::gate::{GateResult, ListedGate, StarterGates};
use codemap_changes::pr_comment::Comment;
use codemap_impact::{Affected, AffectedTest, Exploration, Impact, Trace};
use codemap_plan::PlanAnswer;
use codemap_query::format::{BadgeAnswer, CodeQualityIssue, Preview};
use codemap_query::verify::Report;
use codemap_query::{
    Baseline, ComparisonAnswer, CountAnswer, DecisionSurface, DroppedBaseline, GroupedAnswer,
    SavedBaseline, TableDefinition,
};
use codemap_recipes::Entry;
use codemap_search::{context, file, show, text};
use codemap_serve::Health;
use schemars::JsonSchema;

/// What each command prints as JSON. The key is the command with the options
/// that change the form of the answer, without `--json`. A command that fails
/// prints an `ErrorAnswer` instead. The short names of recipes, such as
/// `no-callers`, answer as `query`. SARIF has a schema of its own.
///
/// The MCP and HTTP tools give the same answers. An object from them can have
/// `index_freshness` too, as in `GET /health`.
#[derive(JsonSchema)]
#[expect(dead_code, reason = "it only describes the answers")]
pub(crate) struct Answers {
    /// The test files that import what changed.
    affected: Vec<AffectedTest>,
    /// The same list, and what it doesn't know.
    #[serde(rename = "affected --with-summary")]
    affected_with_summary: Affected,
    /// The edits that were made, or that `--dry-run` would make.
    apply: codemap_edits::Answer,
    /// Facts about a change.
    changes: ChangeFacts,
    /// An overview of the project.
    context: context::Answer,
    /// Symbols with their code, callers and callees.
    explore: Exploration,
    /// What the index knows about one file.
    file: file::FileAnswer,
    /// Which gates of the config passed.
    gate: GateResult,
    /// Gates to start with.
    #[serde(rename = "gate --init")]
    gate_init: StarterGates,
    /// The gates of the config.
    #[serde(rename = "gate --list")]
    gate_list: Vec<ListedGate<'static>>,
    /// Who uses a function or a file, and what it uses.
    impact: Impact,
    /// How much of a coverage report went into the index.
    #[serde(rename = "ingest-coverage")]
    ingest_coverage: codemap_coverage::Summary,
    /// What a move changed, or would change with `--dry-run`.
    #[serde(rename = "move")]
    moved: codemap_edits::MoveAnswer,
    /// The comment for a pull request.
    #[serde(rename = "pr-comment")]
    pr_comment: Comment,
    /// The rows of your SQL or of a recipe.
    query: Vec<RowSchema>,
    /// The difference to the rows of a baseline.
    #[serde(rename = "query --baseline")]
    query_baseline: ComparisonAnswer<'static>,
    /// The baselines in the index.
    #[serde(rename = "query --baselines")]
    query_baselines: Vec<Baseline>,
    /// The baseline that was deleted.
    #[serde(rename = "query --drop-baseline")]
    query_drop_baseline: DroppedBaseline<'static>,
    /// The number of rows for a badge of shields.io.
    #[serde(rename = "query --format badge --badge-style json")]
    query_badge: BadgeAnswer,
    /// The rows as a Code Quality report for GitLab.
    #[serde(rename = "query --format codeclimate")]
    query_codeclimate: Vec<CodeQualityIssue<'static>>,
    /// The edits in the rows, line by line.
    #[serde(rename = "query --format diff-json")]
    query_diff: Preview,
    /// The rows by owner, folder or package.
    #[serde(rename = "query --group-by")]
    query_group_by: GroupedAnswer<'static>,
    /// The files that a recipe needs.
    #[serde(rename = "query --print-plan")]
    query_print_plan: PlanAnswer<'static>,
    /// The baseline that was saved.
    #[serde(rename = "query --save-baseline")]
    query_save_baseline: SavedBaseline<'static>,
    /// How many rows there are.
    #[serde(rename = "query --summary")]
    query_summary: CountAnswer<'static>,
    /// The content of the file, and what the tool `decision_surface` answers.
    #[serde(rename = "query --surface <file>")]
    query_surface: DecisionSurface<'static>,
    /// One answer for each statement.
    #[serde(rename = "query batch")]
    query_batch: Vec<BatchedAnswer>,
    /// Recipes with their SQL and parameters.
    recipes: Vec<Entry<'static>>,
    /// The edits that were made, or that `--dry-run` would make.
    rename: codemap_edits::Answer,
    /// The tables and views of the index.
    schema: Vec<TableDefinition>,
    /// Every place of a text, with the function around it.
    search: text::Answer,
    /// Where a name is defined.
    show: show::Answer,
    /// The calls that lead from one function to another.
    trace: Trace,
    /// Whether cited rows are still true.
    verify: Report,
    /// The versions of codemap and of these answers.
    version: VersionAnswer,
    /// Of `codemap serve`.
    #[serde(rename = "GET /health")]
    health: Health,
}

#[derive(JsonSchema)]
#[serde(untagged)]
#[expect(dead_code, reason = "it only describes the answers")]
enum BatchedAnswer {
    Rows(Vec<RowSchema>),
    Count(CountAnswer<'static>),
    Groups(GroupedAnswer<'static>),
    /// This statement failed, the others didn't.
    Error(ErrorAnswer),
}
