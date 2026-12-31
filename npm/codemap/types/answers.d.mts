// Written by `just types` from the Rust program. Don't change it by hand.

/**
 * The version of the JSON that codemap prints: `codemap version --json` has
 * it. It goes up when a field that an answer had is gone, has another name or
 * another type. New fields and new values don't change it, so ignore what you
 * don't know.
 */
export type AnswerFormat = 1;

/**
 * What each command prints as JSON. The key is the command with the options
 * that change the form of the answer, without `--json`. A command that fails
 * prints an `ErrorAnswer` instead. The short names of recipes, such as
 * `no-callers`, answer as `query`. SARIF has a schema of its own.
 *
 * The MCP and HTTP tools give the same answers. An object from them can have
 * `index_freshness` too, as in `GET /health`.
 */
export interface Answers {
  /** The test files that import what changed. */
  affected: AffectedTest[];
  /** The same list, and what it doesn't know. */
  "affected --with-summary": AffectedAnswer;
  /** The edits that were made, or that `--dry-run` would make. */
  apply: ApplyAnswer;
  /** Facts about a change. */
  changes: ChangesAnswer;
  /** An overview of the project. */
  context: ContextAnswer;
  /** Symbols with their code, callers and callees. */
  explore: ExploreAnswer;
  /** What the index knows about one file. */
  file: FileAnswer;
  /** Which gates of the config passed. */
  gate: GateAnswer;
  /** Gates to start with. */
  "gate --init": GateInitAnswer;
  /** The gates of the config. */
  "gate --list": ListedGate[];
  /** Who uses a function or a file, and what it uses. */
  impact: ImpactAnswer;
  /** How much of a coverage report went into the index. */
  "ingest-coverage": IngestCoverageAnswer;
  /** What a move changed, or would change with `--dry-run`. */
  move: MoveAnswer;
  /** The comment for a pull request. */
  "pr-comment": PrCommentAnswer;
  /** The rows of your SQL or of a recipe. */
  query: Row[];
  /** The difference to the rows of a baseline. */
  "query --baseline": ComparisonAnswer;
  /** The baselines in the index. */
  "query --baselines": Baseline[];
  /** The baseline that was deleted. */
  "query --drop-baseline": DroppedBaseline;
  /** The number of rows for a badge of shields.io. */
  "query --format badge --badge-style json": BadgeAnswer;
  /** The rows as a Code Quality report for GitLab. */
  "query --format codeclimate": CodeQualityIssue[];
  /** The edits in the rows, line by line. */
  "query --format diff-json": DiffAnswer;
  /** The rows by owner, folder or package. */
  "query --group-by": GroupedAnswer;
  /** The files that a recipe needs. */
  "query --print-plan": PlanAnswer;
  /** The baseline that was saved. */
  "query --save-baseline": SavedBaseline;
  /** How many rows there are. */
  "query --summary": CountAnswer;
  /** The content of the file, and what the tool `decision_surface` answers. */
  "query --surface <file>": DecisionSurface;
  /** One answer for each statement. */
  "query batch": BatchedAnswer[];
  /** Recipes with their SQL and parameters. */
  recipes: RecipeEntry[];
  /** The edits that were made, or that `--dry-run` would make. */
  rename: ApplyAnswer;
  /** The tables and views of the index. */
  schema: TableDefinition[];
  /** Every place of a text, with the function around it. */
  search: SearchAnswer;
  /** Where a name is defined. */
  show: ShowAnswer;
  /** The calls that lead from one function to another. */
  trace: TraceAnswer;
  /** Whether cited rows are still true. */
  verify: VerifyAnswer;
  /** The versions of codemap and of these answers. */
  version: VersionAnswer;
  /** Of `codemap serve`. */
  "GET /health": Health;
}

interface AffectedTest {
  test_path: string;
  /** `0` for a test that was changed itself. */
  impact_depth: number;
  /** The import that only says which package the test needs. */
  package_fallback?: string;
  /**
   * What is loaded for the test without an import that leads to it: a setup file
   * or the config of the test runner, a `conftest.py`, or an `__init__.py`.
   */
  loaded_through?: string;
  /** Nothing of the change is left when the test runs. */
  only_types?: boolean;
}

interface AffectedAnswer {
  /** What the list is, in words. */
  answer: string;
  actions?: AffectedAction[];
  matches: AffectedTest[];
  summary: AffectedSummary;
}

interface AffectedAction {
  type: string;
  description: string;
}

interface AffectedSummary {
  tests: number;
  max_depth_reached: number;
  /** How many tests need the change only for its types. */
  only_types?: number;
  terminated_by: AffectedEnd;
  coverage: AffectedCoverage;
  /**
   * What a changed lock file or `package.json` brings, or who asks for the
   * packages of the question.
   */
  package_updates?: PackageUpdate[];
  /**
   * Changed files that aren't code whose imports codemap follows, and that no
   * import leads to.
   */
  unfollowed_files?: string[];
  warnings?: string[];
}

type AffectedEnd = "exhausted" | "depth" | "unresolved" | "unfollowed";

/** How much of the project the index holds. */
interface AffectedCoverage {
  /** Always `full`: a part of the project can't answer this. */
  coverage: string;
  indexed_files: number;
  include_set_files: number;
  anchor_count: number;
}

/** A package that is there in another version now, or that somebody asks about. */
interface PackageUpdate {
  /** As the `package.json` calls it. */
  package: string;
  /** The folder of that `package.json`, `.` for the project itself. */
  folder: string;
  before?: string;
  after?: string;
  /** The nearest packages behind it that are different. */
  through?: string[];
  /** How many more of them there are. */
  through_more?: number;
  import_files: number;
  /** The first scripts and configs that name it. Nobody knows what they reach. */
  named_in?: string[];
}

interface ApplyAnswer {
  mode: ApplyMode;
  applied: boolean;
  files: AppliedFile[];
  conflicts: ApplyConflict[];
  hint?: string;
  summary: ApplySummary;
  /** Places that may mean the same thing and were left alone. */
  skipped_uses?: SkippedUse[];
  passes?: number;
  terminated_by?: ApplyEnd;
}

type ApplyMode = "dry-run" | "apply";

interface AppliedFile {
  file_path: string;
  rows_applied: number;
}

interface ApplyConflict {
  file_path: string;
  line_start: number;
  before_pattern: string;
  actual_at_line: string;
  reason: ConflictReason;
  signal_id?: string;
}

/** Why a row can't be applied. */
type ConflictReason = "file missing" | "line out of range" | "line content drifted" | "path escapes project root" | "path is a symlink" | "path targets Git metadata" | "path belongs to another worktree or repository" | "file content changed since rows were computed" | "file is not valid UTF-8" | "invalid if_hash" | "invalid column_start" | "duplicate edit on same line" | "evidence stale" | "evidence unverifiable" | "invalid evidence_hash" | "new place is taken";

interface ApplySummary {
  files: number;
  files_modified: number;
  rows: number;
  rows_applied: number;
  conflicts: number;
  files_with_conflicts: number;
}

interface SkippedUse {
  file_path: string;
  /** 1 if the file could not be read. */
  line_start: number;
  /** Why codemap can't say more about this file. */
  reason?: string;
}

/** Why `--until-empty` ended. */
type ApplyEnd = "empty" | "cap" | "conflicts" | "complete";

/** Everything about a change. */
interface ChangesAnswer {
  base: BaseCommit;
  files: ChangedFiles;
  declarations: DeclarationCounts;
  changed_settings: string[] | null;
  package_names: PackageNames[];
  removed_exports_in_use: RemovedExport[];
  /** Only in Go. */
  other_versions?: OtherVersion[];
  /** Only for Go: removed methods that an interface of the project asks for. */
  asked_methods?: AskedMethod[];
  /** Only in Python. */
  still_called?: StillCalled[];
  import_cycles: ImportCycle[];
  grown_cycles: GrownCycle[];
  declared_packages: ChangedPackage[];
  /** Those that a lock file brings in another version. */
  package_updates?: PackageUpdate[];
  lost_last_use: LostUse[];
  list: DeclarationFacts[];
  left_out: number;
  removed_without_use_outside: RemovedDeclaration[];
  /** No use of these is known either, but something speaks against it. */
  removed_but_may_be_used?: MayBeUsed[];
  unknown: UnknownFacts;
}

interface BaseCommit {
  /** As it was asked for. */
  ref: string;
  commit: string;
}

interface ChangedFiles {
  changed: number;
  compared: number;
  tests: number;
  without_changed_declarations: string[];
}

interface DeclarationCounts {
  changed: number;
  added: number;
  removed: number;
  moved: number;
  only_comments: number;
}

/** The names that an entry of a package gained or lost. */
interface PackageNames {
  entry: string;
  added: string[];
  removed: string[];
}

/** An export that is gone, although files that didn't change import it. */
interface RemovedExport {
  name: string;
  file_path: string;
  files_outside_change: string[];
}

/** A declaration that is gone from one file, and is still in another one of its package. */
interface OtherVersion {
  name: string;
  file_path: string;
  still_in: Place;
}

/** A line of a file, written `src/save.ts:3`. */
interface Place {
  file_path: string;
  line_start: number;
}

/** A method that is gone, though its type had every method of this interface before. */
interface AskedMethod {
  name: string;
  file_path: string;
  interface: string;
  interface_in: Place;
}

interface StillCalled {
  name: string;
  file_path: string;
  places: Place[];
  /**
   * A class outside of the project that its own class inherits from. The calls lead
   * there if it has a method of that name.
   */
  unless_inherited_from: string | null;
}

interface ImportCycle {
  kind: string;
  files: number;
  path: string;
}

/** An import cycle of the base that got more files. */
interface GrownCycle {
  files_before: number;
  files: number;
  /** Files that were in no cycle at the base. */
  joined: string[];
}

interface ChangedPackage {
  name: string;
  package_files: PackageFileChange[];
  /** How many others declare it too. */
  other_package_files: number;
  import_files: number;
  undeclared_in: string[];
  possible_uses: Place[];
  /** Nothing for a package that no manifest declares any more. */
  named_in: MentionPlace[] | null;
}

interface PackageFileChange {
  file_path: string;
  /** Such as `dependencies`. Empty if it isn't there. */
  kinds_before: string[];
  kinds_now: string[];
}

interface MentionPlace {
  file_path: string;
  line_start: number | null;
}

interface LostUse {
  kind: string;
  /** Nothing for a whole file. */
  name: string | null;
  file_path: string;
  line_start: number | null;
  used_before: Users;
  /** Tests that still use it. */
  test_files: string[];
  possible_uses: Place[];
  package_entries: string[];
  is_framework_entry: boolean;
}

interface Users {
  files: string[];
  test_files: string[];
}

interface DeclarationFacts {
  change: DeclarationChange;
  name: string;
  kind: string;
  file_path: string;
  line_start: number;
  kind_before: string | null;
  moved_from: string | null;
  renamed_from: string | null;
  signature_changed: boolean;
  export: ExportChange;
  package_entries: string[];
  lines: MeasuredChange;
  cognitive_complexity: ComplexityChange;
  used_in: Uses;
  possible_uses: PossibleUses;
  nearest_test?: Nearest;
  coverage_pct: number | null;
  methods?: DeclarationFacts[];
}

type DeclarationChange = "added" | "changed" | "moved" | "removed";

type ExportChange = "added" | "kept" | "none" | "removed";

interface MeasuredChange {
  base: number | null;
  now: number | null;
  /** How many of the project's functions have a smaller value, in percent. */
  position_pct: number | null;
}

interface ComplexityChange {
  base: number | null;
  now: number | null;
  /** How many of the project's functions have a smaller value, in percent. */
  position_pct: number | null;
  /** The most complex function, which can be one inside. */
  base_function: string | null;
  now_function: string | null;
}

interface Uses {
  /** The first in each file, those outside of the change first. Without tests. */
  places: Place[];
  test_files: string[];
  files_outside_change: number;
  /** Members above it whose calls count too. */
  through: string[];
}

interface PossibleUses {
  count: number;
  first: Place[];
  /**
   * Imports such as `$lib/api` that lead to no file. The uses are there if they
   * mean this one.
   */
  through_unresolved?: string[];
}

/** Which test comes next to code that no test uses. */
type Nearest = NearestTest | null;

interface NearestTest {
  file_path: string;
  imports: number;
  /** The change touches this test, so it goes before a nearer one. */
  in_change: boolean;
}

interface RemovedDeclaration {
  name: string;
  file_path: string;
  methods?: string[];
}

/** The first reason that there is. */
interface MayBeUsed {
  name: string;
  file_path: string;
  methods?: string[];
  reason: MayBeUsedReason;
  /** The words of `unimported-exports`, if the reason is `lists`. */
  why?: string;
  /** The decorator or the class. */
  who?: string;
  /** The first places. */
  places?: string[];
  more_places?: number;
  /** There are even more, and nobody counted them. */
  is_cut?: boolean;
}

type MayBeUsedReason = "decorator" | "class_decorator" | "used" | "name_fits" | "asked_by_name" | "language" | "convention" | "base_class" | "interface" | "lists";

interface UnknownFacts {
  settings: string | null;
  not_indexed: string[];
  without_code: WithoutCode[];
  not_parsed: string[];
  not_in_base_index: string[];
  outside_project: number;
  /** In the changed files. */
  unresolved_imports: UnresolvedImport[];
  /** In other files, and they may mean a changed one. */
  may_import_change?: UnresolvedImport[];
  /** Nobody knows which packages these change. */
  unread_lockfiles?: UnreadLockfile[];
  is_coverage_measured: boolean;
}

interface WithoutCode {
  extension: string;
  files: number;
}

interface UnresolvedImport {
  file_path: string;
  source: string;
}

interface UnreadLockfile {
  file_path: string;
  /** The end of a sentence, such as "it has conflicts of a merge". */
  reason: string;
}

interface ContextAnswer {
  codemap: CodemapVersion;
  project: ProjectFacts;
  recipes: RecipeTitle[];
  resolution_coverage: ResolutionCoverage | null;
  index_freshness: IndexFreshness;
  sample_markers?: SampleMarker[];
  start_here?: StartHere;
  codebase_map?: CodebaseMap;
  map_id?: string;
  intent?: Intent;
}

interface CodemapVersion {
  cli_version: string;
  schema_version: number;
}

interface ProjectFacts {
  root: string;
  file_count: number;
  last_indexed_commit: string | null;
  languages: Language[];
}

interface Language {
  language: string;
  files: number;
}

interface RecipeTitle {
  id: string;
  description: string;
}

/** How many imports lead somewhere. */
interface ResolutionCoverage {
  total: number;
  /** They lead to a file of the index. */
  resolved: number;
  /** They lead to a package. */
  external: number;
  /** They lead to a file that isn't in the index. */
  not_indexed: number;
  /** They lead nowhere. */
  unresolved: number;
  /**
   * The share of the imports within the project that lead to no file of the
   * index.
   */
  unresolved_ratio: number;
  /** The most frequent ones. */
  top_unresolved: SpecifierCount[];
  top_not_indexed: SpecifierCount[];
}

interface SpecifierCount {
  /** As the import names it. */
  specifier: string;
  count: number;
}

/** `index_freshness` in the answers. */
interface IndexFreshness {
  coverage: IndexCoverage;
  parse_error_files: number;
  head_commit: string | null;
  last_indexed_commit: string | null;
  /** Another commit is checked out than the one of the index. */
  commit_drift: boolean;
  watch_active: boolean;
  /** The watcher knows of changes that aren't in the index yet. */
  pending_sync: boolean;
  pending_paths: number;
  reindex_in_flight: boolean;
  warning: string | null;
  /** Only if somebody has looked at the files. */
  disk_ahead_of_index?: boolean;
  unindexed_change_count?: number;
  history_incompatible?: boolean;
  resolution_coverage?: ResolutionCoverage;
  /** The index was updated for this answer. */
  auto_indexed?: AutoIndexed;
}

/** How much of the project the index holds. */
interface IndexCoverage {
  coverage: IndexExtent;
  indexed_files: number;
  /** How many files the project has. */
  include_set_files: number;
  /** The names that somebody asked for, if only the files with them were read. */
  anchors: string[];
}

type IndexExtent = "full" | "partial";

interface AutoIndexed {
  mode: IndexMode;
  files: number;
  elapsed_ms: number;
}

type IndexMode = "full" | "incremental" | "scoped" | "imports";

interface SampleMarker {
  file_path: string;
  line_number: number;
  kind: string;
  content: string;
}

interface StartHere {
  classified_as: string;
  hint: string;
  index_summary: IndexSummary;
  recipes: StarterRecipe[];
  hub_leaders: Hub[];
  churn_hint?: string;
}

interface IndexSummary {
  files: number;
  symbols: number;
  imports: number;
  components: number;
  dependencies: number;
  file_churn: number;
}

interface StarterRecipe {
  id: string;
  description: string;
  /** The MCP tool that runs it. */
  tool: string;
}

/** A file that many others import. */
interface Hub {
  file_path: string;
  fan_in: number;
  signatures: HubSymbol[];
}

interface HubSymbol {
  name: string;
  kind: string;
  signature: string;
  snippet?: string;
  missing?: boolean;
  stale?: boolean;
  /**
   * Why there is no snippet: the file has changed, and nobody can say where
   * this is now.
   */
  note?: string;
}

interface CodebaseMap {
  hub_paths: string[];
  cli_entry_hints: EntryHint[];
}

interface EntryHint {
  surface: string;
  id: string;
  maps_to: string;
  note?: string;
}

interface Intent {
  input: string;
  classified_as: string;
  matched_recipes: string[];
  hint: string;
}

interface ExploreAnswer {
  names: string[];
  rows: Neighbour[];
  snippets: Snippet[];
  truncated: boolean;
  truncation?: ExploreTruncation;
  warning?: string;
}

/** A caller, a callee or a neighbouring file. */
interface Neighbour {
  /** Whose neighbour it is. */
  symbol: string;
  name?: string;
  edge: Edge;
  depth: number;
  via_base?: boolean;
  by_name?: boolean;
  not_followed?: boolean;
  /** Without one, only the file of the call is known. */
  kind?: string;
  file_path: string;
  line_start?: number;
  line_end?: number;
  signature?: string;
}

type Edge = "called_by" | "called_by_name" | "called_via_base" | "calls" | "created_by" | "creates" | "depends_on" | "depended_on_by" | "extended_by" | "implemented_by" | "imports" | "imported_by" | "used_by";

/** A definition with its code. */
interface Snippet {
  name: string;
  kind: string;
  file_path: string;
  line_start: number;
  line_end: number;
  signature: string;
  /** The line of the name, which can be below `line_start`. */
  name_line: number;
  name_column_start: number;
  /** The first column behind it. */
  name_column_end: number;
  is_exported: number;
  parent_name: string | null;
  visibility: string | null;
  source?: string;
  /**
   * The file changed after the last index. The code and its lines are those of
   * now, and everything else is as it was.
   */
  stale: boolean;
  missing: boolean;
  /**
   * Why there is no code: the file has changed, and nobody can say where this
   * is now.
   */
  note?: string;
  source_truncated?: boolean;
}

/** Which lists don't show everything. */
interface ExploreTruncation {
  rows?: boolean;
  files?: boolean;
  snippets?: boolean;
  message: string;
}

/** What the index knows about one file. */
interface FileAnswer {
  path: string;
  language: string;
  line_count: number;
  symbols: FileSymbol[];
  imports: FileImport[];
  exports: FileExport[];
  /** `null` if nobody measured the file. */
  coverage: FileCoverage | null;
  /** For a file of a language that codemap doesn't follow yet: what is missing. */
  note?: string;
}

interface FileSymbol {
  name: string;
  kind: string;
  line_start: number;
  line_end: number;
  signature: string;
  is_exported: number;
  is_default_export: number;
  parent_name: string | null;
  visibility: string | null;
  doc_comment: string | null;
}

interface FileImport {
  source: string;
  /** `null` if it leads to no file of the project. */
  resolved_path: string | null;
  /** The names in the import. */
  specifiers: string[];
  is_type_only: boolean;
  line_number: number;
}

interface FileExport {
  name: string;
  kind: string;
  is_default: number;
  /** For `export { a } from "./b"`. */
  re_export_source: string | null;
}

interface FileCoverage {
  /** The file has changed since then, so this may be about older code. */
  is_outdated?: boolean;
  /** Without the code outside of functions. */
  measured_symbols: number;
  avg_coverage_pct: number | null;
  per_symbol: SymbolCoverage[];
}

interface SymbolCoverage {
  /** `<module>` for the code outside of functions. */
  name: string;
  line_start: number;
  coverage_pct: number | null;
  hit_statements: number;
  total_statements: number;
}

interface GateAnswer {
  status: GateStatus;
  generalWarning?: string;
  /** With `--base`: what this change does to the gates. */
  changes?: GateChanges;
  gates: GateOutcome[];
}

type GateStatus = "pass" | "fail" | "warn";

type GateChanges = {
  unread: string;
} | {
  gates: GateChange[];
  settings: string[];
};

interface GateChange {
  name: string;
  change: GateChangeKind;
  /** Only for a changed gate. */
  settings?: GateSettingChange[];
  /** The new version, tried on the code of this change. It doesn't count yet. */
  after_merge?: GateTrial;
}

type GateChangeKind = "added" | "changed" | "removed";

/**
 * Without `from` and `to` for a text or SQL: the diff shows these better.
 * `null` is a setting that isn't there.
 */
interface GateSettingChange {
  setting: string;
  from?: unknown;
  to?: unknown;
}

type GateTrial = {
  error: string;
} | {
  count: number;
  counted?: string;
  max: number;
  warnings?: string[];
};

type GateOutcome = BrokenGate | CountedGate;

/**
 * A gate that can't run, such as one with a broken query. The result is
 * `fail`, whatever its level.
 */
interface BrokenGate {
  name: string;
  level: GateLevel;
  status: GateStatus;
  error: string;
}

type GateLevel = "error" | "warning" | "note";

interface CountedGate {
  name: string;
  level: GateLevel;
  /** From the config: what to do when it fails. */
  message?: string;
  status: GateStatus;
  count: number;
  /**
   * `count` in words when several rows are one finding, such as
   * `2 cycles, 7 rows`.
   */
  counted?: string;
  max: number;
  /** Import cycles of the base that got more files. They don't count. */
  grown_cycles?: GrownCycle[];
  /** What the rows can't say, as `query` does. */
  warnings?: string[];
  /** What to do with a row, from the recipe. */
  actions?: RecipeAction[];
  rows: Row[];
}

/** What to do with the rows, for agents. */
interface RecipeAction {
  /** What it is for, such as `review-uses`. */
  type: string;
  description?: string;
  command?: string;
  /** Whether the edits may be applied without a person. */
  auto_fixable?: boolean;
}

/** The names are the columns of the SQL, so no type can know them. */
type Row = Record<string, Cell>;

type Cell = null | number | string | Bytes;

/** A `BLOB`, as `Buffer` in Node.js writes it. */
interface Bytes {
  type: string;
  data: number[];
}

interface GateInitAnswer {
  config_file: string;
  /** A `config.ts` is code, which nobody but a person changes. */
  can_write: boolean;
  written: boolean;
  add: StarterGate[];
  skipped: SkippedGate[];
}

interface StarterGate {
  /** The question behind it. */
  asks: string;
  gate: Gate;
}

/** A question whose rows are counted against a limit. */
interface Gate {
  name: string;
  recipe?: string;
  params?: Record<string, unknown>;
  sql?: string;
  scope?: GateScope;
  max?: number;
  level: GateLevel;
  message?: string;
}

type GateScope = "all" | "introduced" | "changed";

interface SkippedGate {
  name: string;
  reason: string;
}

/** A gate of the config. */
interface ListedGate {
  name: string;
  /** Its id, unless the gate has its own SQL. */
  recipe?: string;
  sql?: string;
}

interface ImpactAnswer {
  answer: string;
  warning?: string;
  note?: string;
  folders?: CallerFolder[];
  more_folders?: MoreCallerFolders;
  target: ImpactTarget;
  direction: Directions;
  via: ImpactBackend[];
  depth_limit: number;
  skipped_backends?: SkippedBackend[];
  /** Members of interfaces and base classes that the target stands in for. */
  base_members?: BaseMember[];
  matches: ImpactMatch[];
  summary: ImpactSummary;
  possible_calls?: PossibleCalls;
  not_checked?: NotChecked;
  /** Only if nothing calls or uses the target. */
  still_named?: StillNamed;
}

/** A folder with direct callers. */
interface CallerFolder {
  folder: string;
  direct: number;
  uncertain?: number;
}

/** The folders that `folders` leaves out. */
interface MoreCallerFolders {
  folders: number;
  direct: number;
  uncertain?: number;
}

/** What is asked for: a file, a function, a member, or another symbol. */
interface ImpactTarget {
  kind: NodeKind;
  name: string;
  member_of?: string;
  /** The files that define it, or the file itself. */
  matched_in: string[];
  property_kind?: PropertyKind;
  is_private?: boolean;
  /** Files with a private property of this name, which isn't meant. */
  also_private_in?: string[];
}

type NodeKind = "symbol" | "file" | "package";

type PropertyKind = "property" | "getter" | "setter" | "getter and setter" | "enum_member" | "type_member" | "prop";

type Directions = "up" | "down" | "both";

type ImpactBackend = "dependencies" | "calls" | "imports";

interface SkippedBackend {
  backend: ImpactBackend;
  reason: string;
}

/** A member of an interface or a base class that the target stands in for. */
interface BaseMember {
  member: string;
  file_path: string;
  line_start: number;
}

interface ImpactMatch {
  depth: number;
  direction: Direction;
  edge: Edge;
  kind: NodeKind;
  name?: string;
  file_path: string;
  /** Where it is defined. For a use, where that is. */
  line_start?: number;
  via_base?: boolean;
  by_name?: boolean;
  /** A use without a call that only names a type: `shop: Shop`. */
  as_type?: boolean;
  not_followed?: boolean;
  call_lines?: number[];
  /** If there is more than one. */
  calls?: number;
  /** The code of the first call. */
  call?: string;
  /** The code of a use. */
  code?: string;
}

type Direction = "up" | "down";

interface ImpactSummary {
  nodes: number;
  max_depth_reached: number;
  by_kind: {
    file?: number;
    package?: number;
    symbol?: number;
  };
  terminated_by: ImpactEnd;
  /** Uses of a property. */
  uses?: number;
  uses_by_name?: number;
  uses_without_call?: number;
  /** How many of these only name a type. */
  uses_as_type?: number;
}

/** Why the walk ended. */
type ImpactEnd = "depth" | "limit" | "callers_may_be_missing" | "not_everything_checked" | "exhausted";

interface PossibleCalls {
  /** Functions. */
  total: number;
  /** Those that may call the target itself. */
  direct: number;
  places: PossibleCallPlace[];
  more_places?: string[];
}

/** A function whose calls may be calls of the target. */
interface PossibleCallPlace {
  caller_name: string;
  callee_name: string;
  file_path: string;
  line_start: number;
  /** Other lines of the same function that may call it, too. */
  more_lines?: number[];
  calls: number;
  may_call: string[];
}

/** Where a caller could hide, each list with the names of the target first. */
interface NotChecked {
  same_name?: SameName[];
  more_same_name?: number;
  passed_on?: PassedOn[];
  more_passed_on?: number;
  module_passed_on?: ModulePassedOn[];
  more_module_passed_on?: number;
  in_unnamed_objects?: ModulePassedOn[];
  more_in_unnamed_objects?: number;
  taken_from_unknown_files?: ModulePassedOn[];
  more_taken_from_unknown_files?: number;
  /**
   * Lines with a text that may be the name of the target, as in `getattr(part, "save")`
   * or `f"on_{event}"`. Only in Python.
   */
  asked_by_name?: ModulePassedOn[];
  outside_callers?: OutsideCaller[];
  more_outside_callers?: number;
  creators?: Creator[];
  more_creators?: number;
  own_versions?: OwnVersion[];
  more_own_versions?: number;
  in_components?: UncheckedImports[];
  more_in_components?: number;
  imports_to_no_file?: UncheckedImports[];
  more_imports_to_no_file?: number;
  conditional_imports?: ConditionalImports[];
  more_conditional_imports?: number;
}

/** `.save` on something whose type nobody knows. */
interface SameName {
  name: string;
  uses: number;
  more_uses?: boolean;
  /** Only for a few. */
  places?: string[];
}

/** The function itself is handed on. */
interface PassedOn {
  name: string;
  only_tests?: boolean;
  first_use: string;
  uses: number;
}

/**
 * Places where something gets the function together with others: its file, or
 * the object that holds it.
 */
interface ModulePassedOn {
  name: string;
  only_tests?: boolean;
  uses: number;
  places: string[];
  more_uses?: number;
}

/** Who may call a function from outside of the project. */
interface OutsideCaller {
  name: string;
  by: Outsider;
  /** The code that makes the language call it, the decorator, or the class above. */
  who: string;
  /** The class that has the decorator or the class above. */
  class?: string;
  place?: string;
  /** Other functions of the name that something calls as well. */
  more?: number;
}

type Outsider = "language" | "decorator" | "class_decorator" | "extends" | "implements" | "decorated_type" | "package" | "entry_file" | "file_not_imported" | "test_tool" | "unused_lists";

/** A function that makes the function. */
interface Creator {
  name: string;
  file_path: string;
  line_start: number;
}

/** What a class below has in place of the member. */
interface OwnVersion {
  name: string;
  file_path: string;
  line_start: number;
  calls: number;
  first_call: string;
}

interface UncheckedImports {
  name: string;
  first_import: string;
  files: number;
}

/** Imports that lead to the file only under a condition of a `package.json`. */
interface ConditionalImports {
  name: string;
  /** Such as `browser`. */
  condition: string;
  first_import: string;
  files: number;
}

/** Lines that import the target or pass it on, although nothing uses it. */
interface StillNamed {
  lines: number;
  files: number;
  /** The first ones, such as `src/index.ts:3`. */
  places: string[];
  more_places?: number;
}

interface IngestCoverageAnswer {
  ingested: IngestedCoverage;
  skipped: SkippedCoverage;
  /**
   * Files that have changed since the report was written, so its lines may
   * belong to other functions by now.
   */
  changed_files?: string[];
  /** Rows of files that aren't in the index any more. */
  pruned_orphans: number;
  /**
   * The folder of the project that relative paths count from, because the
   * report of a package lies there.
   */
  counted_from?: string;
  /**
   * The folder that was dropped from the start of the paths, because the
   * report comes from a checkout elsewhere.
   */
  stripped_prefix?: string;
  /**
   * Folders that somebody can pass as the prefix to strip, when it isn't clear
   * which one is right.
   */
  possible_prefixes?: CoveragePrefix[];
  format: CoverageFormat;
}

interface IngestedCoverage {
  symbols: number;
  files: number;
}

interface SkippedCoverage {
  /** Files that aren't in the index, also those outside of the project. */
  unmatched_files: number;
  outside_root: number;
  /** Files whose places are those of compiled code, without a source map. */
  compiled_files?: number;
}

/** A folder that isn't here, at the start of the paths in a report. */
interface CoveragePrefix {
  prefix: string;
  /** How many files of the report are in the index without it. */
  files: number;
}

type CoverageFormat = "istanbul" | "lcov" | "v8";

interface MoveAnswer {
  mode: ApplyMode;
  applied: boolean;
  moved: MovedFile[];
  /**
   * Imports that lead to the same files as before. All paths here are those
   * after the move, in a dry run too.
   */
  changed: ChangedName[];
  /** Places that may need a change, and that codemap left alone. */
  left_alone: LeftAlone[];
  /** Why nothing was written: files that changed in the meantime. */
  conflicts: ApplyConflict[];
  summary: MoveSummary;
}

interface MovedFile {
  from: string;
  to: string;
  /** What moves from the one file to the other. Nothing if the file itself moves. */
  symbol?: string;
}

interface ChangedName {
  file_path: string;
  line_start: number;
  /** Empty for what is new there. */
  before: string;
  /** Empty for what is gone. */
  after: string;
}

interface LeftAlone {
  file_path: string;
  line_start: number;
  /** What stands there. */
  text: string;
  reason: string;
}

interface MoveSummary {
  files_moved: number;
  symbols_moved: number;
  /** Files with a changed import, also those that moved. */
  files_changed: number;
  names_changed: number;
  left_alone: number;
  conflicts: number;
}

interface PrCommentAnswer {
  markdown: string;
  /** The reports say nothing about the change. */
  is_empty: boolean;
}

/** What changed since a baseline. */
interface ComparisonAnswer {
  baseline: Baseline;
  /** `null` if the data for it is missing, such as coverage. */
  current_row_count: number | null;
  /** What to do with the added rows, from the recipe. */
  actions?: RecipeAction[];
  /** What isn't in the rows, because something may use it. */
  left_out?: LeftOut;
  added: RowsOrCount;
  removed: RowsOrCount;
}

/** What is known of a baseline without its rows. */
interface Baseline {
  name: string;
  recipe_id: string | null;
  row_count: number;
  /** The commit that was checked out. */
  git_ref: string | null;
  /** Milliseconds since 1970. */
  created_at: number;
}

/** How many things a list doesn't have, because something may use them. */
interface LeftOut {
  /** How many there are. */
  count: number;
  /** How many for each value of `why`, the most first. */
  why: Record<string, number>;
  /** The parameter that lists them too. */
  show_with: string;
}

/** A summary has only the number: `null` if the data for it is missing. */
type RowsOrCount = Row[] | number | null;

/** A baseline that was deleted. */
interface DroppedBaseline {
  /** Its name. */
  dropped: string;
}

/** An endpoint of shields.io, and the count. */
interface BadgeAnswer {
  schemaVersion: number;
  label: string;
  message: string;
  color: string;
  /** `null` if the data for it is missing, such as coverage. */
  count: number | null;
}

/** One finding in the report that GitLab reads. */
interface CodeQualityIssue {
  description: string;
  check_name: string;
  fingerprint: string;
  severity: string;
  location: CodeQualityPlace;
}

interface CodeQualityPlace {
  path: string;
  lines: CodeQualityLines;
}

interface CodeQualityLines {
  begin: number;
}

interface DiffAnswer {
  files: DiffFile[];
  warnings: string[];
  summary: DiffSummary;
}

interface DiffFile {
  file_path: string;
  hunks: DiffHunk[];
  /** The text isn't there any more. */
  stale?: boolean;
  missing?: boolean;
  warnings?: string[];
}

/** One line that changes. */
interface DiffHunk {
  old_start: number;
  old_count: number;
  new_start: number;
  new_count: number;
  lines: DiffLine[];
  /** The same text in the line that no edit means. */
  ambiguity_count: number;
}

interface DiffLine {
  type: DiffSign;
  text: string;
}

type DiffSign = "remove" | "add";

interface DiffSummary {
  files: number;
  hunks: number;
  insertions: number;
  deletions: number;
  skipped: number;
}

/** The rows in groups, the largest first. */
interface GroupedAnswer {
  group_by: GroupBy;
  /** What to do with the rows, from the recipe. */
  actions?: RecipeAction[];
  /** What isn't in the groups, because something may use it. */
  left_out?: LeftOut;
  groups: RowGroup[];
}

type GroupBy = "owner" | "directory" | "package";

interface RowGroup {
  key: string;
  /** `null` if the data for it is missing, such as coverage. */
  count: number | null;
  /** Not in a summary. */
  rows?: Row[];
}

/** Which files a recipe needs. */
interface PlanAnswer {
  anchor: RecipeAnchor;
  mode: PlanMode;
  /** Empty when it needs the whole project. */
  files: string[];
}

/** What a recipe asks about, which decides which files it needs. */
type RecipeAnchor = "symbol" | "file" | "global";

type PlanMode = "scoped" | "full";

/** A baseline that was saved. */
interface SavedBaseline {
  /** Its name. */
  saved: string;
  recipe_id: string | null;
  row_count: number;
  /** The commit that was checked out. */
  git_ref: string | null;
  /** Milliseconds since 1970. */
  created_at: number;
}

/** How many rows there are. */
interface CountAnswer {
  /** `null` if the data for it is missing, such as coverage. */
  count: number | null;
  /** What isn't in the number, because something may use it. */
  left_out?: LeftOut;
}

/** Rows that somebody can cite, and `codemap verify` can check later. */
interface DecisionSurface {
  /** Of this format. */
  version: number;
  recipe: SurfaceSource;
  /** All as texts. */
  params: Record<string, string>;
  param_order: string[];
  index: SurfaceIndex;
  row_count: number;
  rows: Signal[];
}

interface SurfaceSource {
  /** `null` for SQL that somebody wrote. */
  id: string | null;
  sql: string;
  identity: RowIdentity | null;
}

/** What makes a row the same one in another index. */
type RowIdentity = string[] | {
  except: string;
};

/** The index that the rows come from. */
interface SurfaceIndex {
  /** The one that is checked out. */
  commit: string;
  last_indexed_commit: string | null;
  schema_version: number | null;
  fingerprint: string | null;
}

interface Signal {
  /** To cite the row. */
  signal_id: string;
  /** Changes when the row or its files say something else. */
  evidence_hash: string;
  row_key: string;
  row: Row;
  files: CitedFile[];
}

/** A file that a row names. */
interface CitedFile {
  path: string;
  /** `null` if the index doesn't have it. */
  content_hash: string | null;
}

type BatchedAnswer = Row[] | CountAnswer | GroupedAnswer | ErrorAnswer;

/** Why there is no answer. */
export interface ErrorAnswer {
  error: string;
}

/** A recipe in the list that `codemap recipes --json` prints. */
interface RecipeEntry {
  id: string;
  /** The first line of its text. */
  description: string;
  category: string;
  /** A command that runs it. */
  example: string;
  sql: string;
  anchor: RecipeAnchor;
  source: RecipeSource;
  /** Its text, as Markdown. */
  body?: string;
  actions?: RecipeAction[];
  params?: RecipeParam[];
  plan?: RecipePlan;
  measure?: RecipeMeasure;
  group?: RecipeGroup;
  /** It takes the place of a recipe of codemap. */
  shadows?: boolean;
  /** Milliseconds since 1970. */
  last_run_at: number | null;
  run_count: number;
}

/** Who brings a recipe. */
type RecipeSource = "bundled" | "project";

interface RecipeParam {
  name: string;
  type: RecipeParamKind;
  required?: boolean;
  default?: unknown;
  /** The value with which it leaves out no row. */
  no_limit?: unknown;
  /** It changes what is measured, not which rows there are. */
  changes_value?: boolean;
  things?: string;
  description?: string;
}

type RecipeParamKind = "string" | "number" | "boolean";

/** Which files around the anchor it needs too. */
interface RecipePlan {
  scope: RecipePlanScope;
  depthParam?: string;
  prefixParams: string[];
}

type RecipePlanScope = "neighbours" | "importers" | "calls" | "ancestors" | "descendants";

/**
 * For recipes that measure something: the column with the number, what it is
 * a number of, and the columns that say which one.
 */
interface RecipeMeasure {
  column: string;
  things: string;
  path: string;
  name?: string;
}

/** For recipes with several rows for one finding. */
interface RecipeGroup {
  column: string;
  noun: string;
}

interface TableDefinition {
  name: string;
  /** The SQL that creates it. */
  ddl: string;
}

interface SearchAnswer {
  lines: number;
  files: number;
  shown: number;
  sections: SearchSection[];
  hits: SearchHit[];
  /** Files with a syntax error. */
  unparsed: string[];
  languages_without_functions: string[];
  searched_files: number;
  /** If there is no hit, but there would be one in another case. */
  any_case?: SearchCount;
  left_out: SearchLeftOut;
}

interface SearchSection {
  section: Section;
  lines: number;
  files: number;
  not_shown: SearchNotShown;
}

type Section = "code" | "tests" | "other";

interface SearchNotShown {
  lines: number;
  files: number;
  folders: SearchFolder[];
}

interface SearchFolder {
  folder: string;
  lines: number;
  files: number;
}

interface SearchHit {
  file_path: string;
  line_start: number;
  column_start: number;
  column_end: number;
  text: string;
  cut?: SearchCut;
  section: Section;
  symbol: EnclosingSymbol | null;
  /**
   * A part that can't be read starts here, in the function or right next to it. So
   * `symbol` may be wrong.
   */
  syntax_error_line?: number;
  before?: string[];
  after?: string[];
  more_in_symbol?: MoreInSymbol;
}

/** Which part of a long line `text` is. */
interface SearchCut {
  column_start: number;
  line_length: number;
}

interface EnclosingSymbol {
  name: string;
  /** `Store.save` for a function in `save`. */
  inside: string | null;
  kind: string;
  line_start: number;
  line_end: number;
  /** Only for a function that has no entry in the index. */
  indexed_as?: EntryAround;
}

/** What the index knows instead of a function. */
type EntryAround = null | EnclosingSymbol;

interface MoreInSymbol {
  lines: number;
  first_lines: number[];
}

interface SearchCount {
  lines: number;
  files: number;
}

/** What wasn't searched, and why. */
interface SearchLeftOut {
  binary: number;
  repositories: string[];
  /** Out of the project. */
  links: string[];
  pipes: string[];
  /** These were searched, and have the text. */
  generated: string[];
  too_big: string[];
  unreadable: string[];
  /** Only if the text has more than ASCII. */
  not_utf8: string[];
  /** Where the regular expression took too long. */
  too_slow: string[];
}

interface ShowAnswer {
  matches: ShowMatch[];
  /** Why there is no match, or where else the name is. */
  note?: string;
  disambiguation?: Disambiguation;
}

/** A definition, with its code if it was asked for. */
interface ShowMatch {
  name: string;
  kind: string;
  file_path: string;
  line_start: number;
  line_end: number;
  signature: string;
  /** Can be below `line_start`. */
  name_line: number;
  name_column_start: number;
  name_column_end: number;
  is_exported: number;
  parent_name: string | null;
  visibility: string | null;
  /**
   * A part that can't be read starts here, in the definition or right next to
   * it. So its lines and its signature may be wrong.
   */
  syntax_error_line?: number;
  source?: string;
  /**
   * The file changed since it was indexed. The code and its lines are those of
   * now, and everything else is as it was.
   */
  stale?: boolean;
  missing?: boolean;
  /**
   * Why there is no code: the file has changed, and nobody can say where this
   * is now.
   */
  note?: string;
}

interface Disambiguation {
  n: number;
  by_kind: Record<string, number>;
  files: string[];
  hint: string;
}

interface TraceAnswer {
  from: string;
  to: string;
  via?: PathVia;
  /** Empty if there is none. */
  path: TraceHop[];
  /** The functions on the way. */
  snippets: Snippet[];
  truncated: boolean;
  truncation?: TraceTruncation;
  snippets_skipped_reason?: string;
  /** Many imports lead nowhere, so a path may be missing. */
  warning?: string;
  /** What was looked for, if there is no path. */
  note?: string;
}

/** What a path goes through. */
type PathVia = "calls" | "dependencies" | "all";

interface TraceHop {
  file_path: string;
  caller_name: string;
  callee_name: string;
  line_start: number | null;
  hop: number;
  /** `calls`, `creates` or `dependencies` */
  via: string;
}

interface TraceTruncation {
  snippets: boolean;
}

interface VerifyAnswer {
  /** How the surface is called. */
  surface: string;
  surface_version: number;
  /** Whether all citations are valid. */
  ok: boolean;
  counts: CitationCounts;
  citations: Citation[];
}

interface CitationCounts {
  total: number;
  valid: number;
  stale: number;
  unknown: number;
}

interface Citation {
  signal_id: string;
  status: CitationStatus;
  reason?: WhyUnknown;
  /** `null` for SQL that somebody wrote. */
  recipe_id?: string | null;
  row_key?: string;
  /** Where it is cited. */
  sources: string[];
}

type CitationStatus = "valid" | "unknown" | "stale";

type WhyUnknown = "malformed" | "not-in-surface" | "missing";

interface VersionAnswer {
  /** Of codemap. */
  version: string;
  /**
   * The version of the JSON that codemap prints: `codemap version --json` has
   * it. It goes up when a field that an answer had is gone, has another name or
   * another type. New fields and new values don't change it, so ignore what you
   * don't know.
   */
  answer_format: number;
}

/** Whether the server is there, and how its index stands to the files. */
interface Health {
  ok: boolean;
  /** Of codemap. */
  version: string;
  /** Of the JSON that it sends. */
  answer_format: number;
  /** Not without an index. */
  index_freshness?: IndexFreshness;
}

export {};
