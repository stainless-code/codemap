import { setTimeout as delay } from "node:timers/promises";

import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { loadUserConfig, resolveCodemapConfig } from "../config";
import { configureResolver } from "../resolver";
import {
  getExcludeDirNames,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
  getCodemapConfig,
} from "../runtime";
import { AFFECTED_SUMMARY_MCP_PREFIX } from "./affected-engine";
import { assembleMcpInstructions, listSkillTopics } from "./agent-content";
import { buildMcpInstructionsCodebaseMapAppendix } from "./context-engine";
import {
  formatIndexFreshnessMcpBlock,
  jsonPayloadNeedsMcpFreshnessBlock,
  mergeIndexFreshnessIntoJsonPayload,
  resolveTransportIndexFreshness,
  warnIndexFreshnessToStderr,
} from "./index-freshness";
import { hasUsableIndex } from "./index-guard";
import {
  isMcpToolEnabled,
  logMcpToolAllowlist,
  resolveMcpToolAllowlist,
} from "./mcp-tool-allowlist";
import type { McpToolName } from "./mcp-tool-allowlist";
import { withToolAnnotations } from "./mcp-tool-annotations";
import { buildRecipeScope, listQueryRecipeCatalog } from "./query-recipes";
import {
  GRAPH_WARNING_MCP_PREFIX,
  WARNING_MCP_PREFIX,
} from "./resolution-coverage";
import {
  decodeEscapes,
  readResource,
  readResourceGuarded,
} from "./resource-handlers";
import type { ResourcePayload } from "./resource-handlers";
import {
  startServerIndexing,
  serverStopSignal,
  setFirstIndexRun,
  stopServerIndexing,
} from "./server-indexing";
import {
  createManagedWatchSession,
  createStdioDisconnectMonitor,
} from "./session-lifecycle";
import type { ManagedWatchSession } from "./session-lifecycle";
import {
  affectedArgsSchema,
  withAnyIndex,
  applyArgsSchema,
  applyDiffInputArgsSchema,
  applyRowsArgsSchema,
  auditArgsSchema,
  gateArgsSchema,
  contextArgsSchema,
  decisionSurfaceArgsSchema,
  handleDecisionSurface,
  verifyArgsSchema,
  handleVerify,
  dropBaselineArgsSchema,
  handleApply,
  handleApplyDiffInput,
  handleApplyRows,
  handleAudit,
  handleAffected,
  handleContext,
  handleDropBaseline,
  handleIngestChurn,
  handleIngestCoverage,
  exploreArgsSchema,
  handleExplore,
  handleImpact,
  handleNode,
  handleTrace,
  nodeArgsSchema,
  traceArgsSchema,
  handleListBaselines,
  handleQuery,
  withPreparedGate,
  withPreparedQuery,
  handleQueryBatch,
  handleQueryRecipe,
  handleSaveBaseline,
  handleShow,
  handleSnippet,
  handleValidate,
  impactArgsSchema,
  ingestChurnArgsSchema,
  ingestCoverageArgsSchema,
  listBaselinesArgsSchema,
  queryArgsSchema,
  queryBatchArgsSchema,
  queryRecipeArgsSchema,
  saveBaselineArgsSchema,
  showArgsSchema,
  snippetArgsSchema,
  validateArgsSchema,
} from "./tool-handlers";
import type { PreparedToolResult } from "./tool-handlers";
import {
  createPrimeIndex,
  createReindexOnChange,
  DEFAULT_DEBOUNCE_MS,
  resolveRecipesWatchPrefix,
} from "./watcher";

/**
 * MCP server engine — owns the tool / resource registry. CLI shell
 * (`src/cli/cmd-mcp.ts`) handles argv + lifecycle only; this module is
 * the thin wrapper around `@modelcontextprotocol/sdk` that registers
 * 24 JSON-RPC tools (CLI mirrors plus MCP/HTTP resource URIs) and MCP resources
 * (static + templates). Tool bodies are pure handlers in
 * `application/tool-handlers.ts` — same handlers `codemap serve` (HTTP)
 * dispatches. See [`docs/architecture.md` § MCP wiring].
 */

interface ServerOpts {
  version: string;
  root: string;
  configFile?: string | undefined;
  stateDir?: string | undefined;
  /** Test hook — defaults to `process.env`. */
  env?: NodeJS.ProcessEnv | undefined;
  /**
   * If true, boot an in-process file watcher (chokidar via
   * `runWatchLoop`) so the server's tools always read live data without
   * a per-request reindex prelude. Drains pending events on shutdown.
   * See [`docs/architecture.md` § Watch wiring](../../docs/architecture.md#cli-usage).
   */
  watch?: boolean;
  /** Coalesce burst events into one reindex after `debounceMs` of quiet. Only meaningful when `watch: true`. */
  debounceMs?: number;
  /** Override MCP initialize `instructions` (tests + post-bootstrap appendix). */
  instructions?: string;
}

/**
 * Translate the transport-agnostic `ToolResult` into MCP's `content` /
 * `isError` envelope. JSON payloads stringify; formatted text payloads pass
 * through verbatim (already strings).
 */
function wrapToolResult(r: PreparedToolResult, preserveEnvelope = false) {
  if (!r.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            error: r.error,
            index_freshness: r.queryFreshness,
          }),
        },
      ],
    };
  }
  if (r.format === "json") {
    const freshness = r.freshnessSettled
      ? (r.queryFreshness ?? null)
      : (r.queryFreshness ?? resolveTransportIndexFreshness(r.payload));
    const payload = preserveEnvelope
      ? r.payload
      : mergeIndexFreshnessIntoJsonPayload(r.payload, freshness);
    const content: Array<{ type: "text"; text: string }> = [
      { type: "text", text: JSON.stringify(payload) },
    ];
    if (
      freshness !== null &&
      (preserveEnvelope || jsonPayloadNeedsMcpFreshnessBlock(r.payload))
    ) {
      content.push({
        type: "text",
        text: formatIndexFreshnessMcpBlock(freshness),
      });
    }
    if (r.warning !== undefined) {
      content.push({
        type: "text",
        text: `${GRAPH_WARNING_MCP_PREFIX}${r.warning}`,
      });
    }
    if (r.generalWarning !== undefined) {
      content.push({
        type: "text",
        text: `${WARNING_MCP_PREFIX}${r.generalWarning}`,
      });
    }
    if (r.affectedSummary !== undefined) {
      content.push({
        type: "text",
        text: `${AFFECTED_SUMMARY_MCP_PREFIX}${JSON.stringify(r.affectedSummary)}`,
      });
    }
    return { content };
  }
  const content = [{ type: "text" as const, text: r.payload }];
  if (r.queryFreshness)
    content.push({
      type: "text",
      text: formatIndexFreshnessMcpBlock(r.queryFreshness),
    });
  if (r.generalWarning !== undefined)
    content.push({
      type: "text",
      text: `${WARNING_MCP_PREFIX}${r.generalWarning}`,
    });
  return { content };
}

/**
 * Build a fully-configured `McpServer` instance with every codemap tool
 * and resource registered. Doesn't connect to a transport — caller owns
 * lifecycle (production: `runMcpServer` attaches stdio; tests:
 * `InMemoryTransport.createLinkedPair()` for in-process driving).
 */
export function createMcpServer(opts: ServerOpts): McpServer {
  const allowlistResolved = resolveMcpToolAllowlist(opts.env ?? process.env);
  const server = new McpServer(
    {
      name: "codemap",
      version: opts.version,
    },
    {
      instructions: opts.instructions ?? assembleMcpInstructions(),
    },
  );

  const registered: McpToolName[] = [];
  const maybeRegister = (name: McpToolName, register: () => void): void => {
    if (!isMcpToolEnabled(name, allowlistResolved.allowlist)) return;
    register();
    registered.push(name);
  };

  maybeRegister("query", () => registerQueryTool(server, opts));
  maybeRegister("query_batch", () => registerQueryBatchTool(server, opts));
  maybeRegister("query_recipe", () => registerQueryRecipeTool(server, opts));
  maybeRegister("audit", () => registerAuditTool(server));
  maybeRegister("gate", () => {
    server.registerTool(
      "gate",
      withToolAnnotations("gate", {
        description:
          "Evaluate gates defined in project config. Builds or refreshes the index as needed (respects autoIndex: false). Accepts an optional git base and output format. JSON matches codemap gate --json.",
        inputSchema: gateArgsSchema,
      }),
      async (args) => wrapToolResult(await withPreparedGate(args), true),
    );
  });
  maybeRegister("context", () => registerContextTool(server));
  maybeRegister("validate", () => registerValidateTool(server));
  maybeRegister("save_baseline", () => registerSaveBaselineTool(server, opts));
  maybeRegister("list_baselines", () => registerListBaselinesTool(server));
  maybeRegister("drop_baseline", () => registerDropBaselineTool(server));
  maybeRegister("ingest_coverage", () =>
    registerIngestCoverageTool(server, opts),
  );
  maybeRegister("ingest_churn", () => registerIngestChurnTool(server, opts));
  maybeRegister("show", () => registerShowTool(server, opts));
  maybeRegister("snippet", () => registerSnippetTool(server, opts));
  maybeRegister("impact", () => registerImpactTool(server));
  maybeRegister("affected", () => registerAffectedTool(server, opts));
  maybeRegister("trace", () => registerTraceTool(server, opts));
  maybeRegister("explore", () => registerExploreTool(server, opts));
  maybeRegister("node", () => registerNodeTool(server, opts));
  maybeRegister("apply", () => registerApplyTool(server, opts));
  maybeRegister("apply_rows", () => registerApplyRowsTool(server, opts));
  maybeRegister("apply_diff_input", () =>
    registerApplyDiffInputTool(server, opts),
  );
  maybeRegister("decision_surface", () =>
    registerDecisionSurfaceTool(server, opts),
  );
  maybeRegister("verify", () => registerVerifyTool(server));
  registerResources(server);
  logMcpToolAllowlist(allowlistResolved, registered);

  return server;
}

function registerQueryTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "query",
    withToolAnnotations("query", {
      description:
        'Run one read-only SQL statement against the codemap index (default `.codemap/index.db`). Builds or refreshes the index as needed. Returns a row array by default, {count} under `summary`, {group_by, groups} under `group_by`, baseline diff under `baseline` (incompatible with non-json `format` / `group_by`). Pass `format: "sarif"` / `"annotations"` / `"mermaid"` / `"diff"` / `"diff-json"` / `"codeclimate"` / `"badge"` to receive a formatted payload (incompatible with `summary` / `group_by` / `baseline`). With `format: "badge"`, optional `badge_style: "markdown"` (default) or `"json"` (`codemap-badge/v1`). Mermaid requires `{from, to, label?, kind?}` rows; diff requires `{file_path, line_start, before_pattern, after_pattern}` rows; codeclimate/badge require locatable rows (badge counts them; codeclimate emits one issue per locatable row).',
      inputSchema: queryArgsSchema,
    }),
    async (args) =>
      wrapToolResult(
        await withPreparedQuery(() => handleQuery(args, opts.root)),
      ),
  );
}

function registerQueryRecipeTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "query_recipe",
    withToolAnnotations("query_recipe", {
      description:
        'Run a recipe by id (bundled or project-local). Output rows carry per-row `actions` hints (recipe-only — `query` never adds them). Parametrised recipes accept `params: {key: value}` validated against recipe frontmatter. Compose with `summary` / `changed_since` / `group_by` / `baseline` exactly like `query` (`baseline` adds `actions` on `added` rows only). Pass `format: "sarif"` / `"annotations"` / `"mermaid"` / `"diff"` / `"diff-json"` / `"codeclimate"` / `"badge"` to receive a formatted payload (incompatible with `summary` / `group_by` / `baseline`); SARIF rule id derives from the recipe id (`codemap.<recipe>`). With `format: "badge"`, optional `badge_style: "markdown"` (default) or `"json"` (`codemap-badge/v1`). codeclimate/badge require locatable rows (badge counts them; codeclimate emits one issue per locatable row). List available recipes via the `codemap://recipes` resource.',
      inputSchema: queryRecipeArgsSchema,
    }),
    async (args) =>
      wrapToolResult(
        await withPreparedQuery(
          () => handleQueryRecipe(args, opts.root),
          buildRecipeScope(args.recipe, args.params),
        ),
      ),
  );
}

function registerDecisionSurfaceTool(
  server: McpServer,
  opts: ServerOpts,
): void {
  server.registerTool(
    "decision_surface",
    withToolAnnotations("decision_surface", {
      description:
        "Build a decision surface inline — the same document `codemap query --surface <file>` writes, returned as a response instead of a file. Pass exactly one of `recipe` (+ optional `params`) or `sql`, plus optional `changed_since`. Every row carries a stable `signal_id` and an `evidence_hash`: cite findings by `signal_id`, and check them with `verify` before posting.",
      inputSchema: decisionSurfaceArgsSchema,
    }),
    async (args) =>
      wrapToolResult(
        await withPreparedQuery(
          () => handleDecisionSurface(args, opts.root),
          args.recipe === undefined
            ? undefined
            : buildRecipeScope(args.recipe, args.params),
        ),
      ),
  );
}

function registerVerifyTool(server: McpServer): void {
  server.registerTool(
    "verify",
    withToolAnnotations("verify", {
      description:
        "Check citations against a decision surface from `decision_surface`. Pass the surface inline (`surface`), plus `cite` (`signal_id` values) and/or `text` (scanned for `sig_` tokens, the `--doc` twin). Returns the same report `codemap verify --json` prints: each citation `valid` (row present, evidence unchanged), `stale` (row present, evidence changed) or `unknown` (id not in the surface, row gone, or a broken id in `text`). Stale or unknown citations are a result, not an error; bad input returns a clear error naming `cite`/`text`. Over HTTP, `verify` requests allow up to 16 MiB; every other tool caps at 1 MiB.",
      inputSchema: verifyArgsSchema,
    }),
    async (args) =>
      wrapToolResult(await withPreparedQuery(() => handleVerify(args))),
  );
}

function registerQueryBatchTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "query_batch",
    withToolAnnotations("query_batch", {
      description:
        "Run N read-only SQL statements in one round-trip. Each item is either a bare SQL string (inherits batch-wide flags) or an object {sql, summary?, changed_since?, group_by?} overriding batch-wide flags per-key. Returns an N-element array; per-element shape mirrors single `query`'s output for that statement's effective flag set.",
      inputSchema: queryBatchArgsSchema,
    }),
    async (args) =>
      wrapToolResult(
        await withPreparedQuery(() => handleQueryBatch(args, opts.root)),
      ),
  );
}

function registerAuditTool(server: McpServer): void {
  server.registerTool(
    "audit",
    withToolAnnotations("audit", {
      description:
        "Structural-drift audit. Composes per-delta snapshots (files / dependencies / deprecated) into a {head, deltas} envelope. Two **primary** snapshot sources are mutually exclusive: (1) `base: <ref>` — materialises a git committish (origin/main, HEAD~5, sha, tag) via `git archive | tar -x` to a sha-keyed cache under `.codemap/audit-cache/` (plain tree, no `.git` artifact — `git clean -xdf` and `rm -rf` both sweep it), reindexes into a cached `.codemap/index.db` at that sha, diffs against current. Each `added` row carries `attribution: introduced | inherited` (branch-new vs pre-existing at merge base). Cache hit on second run against same sha is sub-100ms. Requires a git repository — non-git projects get `{error: 'codemap audit: --base requires a git repository.'}`. (2) `baseline_prefix` — auto-resolves <prefix>-{files,dependencies,deprecated} from `query_baselines`. Plus optional **per-delta overrides** via `baselines: {<deltaKey>: <name>}` that compose with either primary source. `summary: true` collapses each delta to {added: N, removed: N, added_introduced?, added_inherited?} (`added_*` only with `base`). `no_index` controls the head-side incremental-index prelude (default re-indexes; watch-active default is no-op since the watcher keeps the index fresh; pass `no_index: false` to force).",
      inputSchema: auditArgsSchema,
    }),
    async (args) => wrapToolResult(await handleAudit(args)),
  );
}

function registerContextTool(server: McpServer): void {
  server.registerTool(
    "context",
    withToolAnnotations("context", {
      description:
        "Project bootstrap snapshot — returns the same envelope `codemap context` prints (project root, schema version, file count, start_here shortcuts, map_id + codebase_map routing card, recipe catalog, index_freshness). Pass include_snippets for one-line export previews on hub leaders (ignored when compact: true). Omit map fields with compact: true or include_codebase_map: false.",
      inputSchema: contextArgsSchema,
    }),
    async (args) => wrapToolResult(await handleContext(args)),
  );
}

function registerValidateTool(server: McpServer): void {
  server.registerTool(
    "validate",
    withToolAnnotations("validate", {
      description:
        "Compare on-disk SHA-256 of indexed files to the indexed `files.content_hash` column. Returns only out-of-sync rows with status `stale` / `missing` / `unindexed` / `rejected` (fresh paths omitted; `rejected` includes optional `reason`: path escapes project root | path escapes via symlink | path resolves outside project root). Output `path` keys are project-relative POSIX paths. Empty `paths` validates every indexed file. Useful for 'codemap doctor' agents that diagnose a stale index before issuing structural queries.",
      inputSchema: validateArgsSchema,
    }),
    async (args) => wrapToolResult(await handleValidate(args)),
  );
}

function registerSaveBaselineTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "save_baseline",
    withToolAnnotations("save_baseline", {
      description:
        "Snapshot the rows of a SQL or recipe under `name` in query_baselines. Polymorphic input: pass exactly one of `sql` (ad-hoc SELECT) or `recipe` (catalog recipe id). Mirrors `codemap query --save-baseline=<name>`'s single-verb shape; the runtime check that exactly one is set keeps the agent from accidentally saving an unintended source.",
      inputSchema: saveBaselineArgsSchema,
    }),
    async (args) =>
      wrapToolResult(
        await withPreparedQuery(() => handleSaveBaseline(args, opts.root)),
      ),
  );
}

function registerListBaselinesTool(server: McpServer): void {
  server.registerTool(
    "list_baselines",
    withToolAnnotations("list_baselines", {
      description:
        "List all saved baselines (no rows_json payload — use the audit tool with a baseline_prefix to compare against current). Returns the same array `codemap query --baselines --json` prints.",
      inputSchema: listBaselinesArgsSchema,
    }),
    async () =>
      wrapToolResult(await withAnyIndex("list_baselines", handleListBaselines)),
  );
}

function registerIngestCoverageTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "ingest_coverage",
    withToolAnnotations("ingest_coverage", {
      description:
        "Ingest a coverage artifact (Istanbul JSON, LCOV, or NODE_V8_COVERAGE directory with `runtime: true`) into the index `coverage` table. Same JSON envelope as `codemap ingest-coverage --json`. Enables coverage-aware recipes (`worst-covered-exports`, `files-by-coverage`, `untested-and-dead`). Args: `path` (required, must resolve inside the project root), `runtime` (optional).",
      inputSchema: ingestCoverageArgsSchema,
    }),
    async (args) =>
      wrapToolResult(
        await withAnyIndex("ingest_coverage", () =>
          handleIngestCoverage(args, opts.root),
        ),
      ),
  );
}

function registerIngestChurnTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "ingest_churn",
    withToolAnnotations("ingest_churn", {
      description:
        "Import precomputed git churn metrics into `file_churn` for non-git repos or CI fixtures. Same JSON envelope as `codemap ingest-churn` (no `--json` flag on MCP — payload is always JSON). Requires a prior index. Rows are preserved as manual churn and fill only paths no derived source covers (a Git/config row is never overridden); re-ingesting updates manual values immediately, and `shadowed` reports preserved rows a derived row currently covers. Rows for paths the index does not list are kept and apply once the path is indexed, and `dropped_paths` reports payload rows path normalization discarded. Enables `churn-complexity-hotspots`. Args: `path` (required, must resolve inside the project root).",
      inputSchema: ingestChurnArgsSchema,
    }),
    async (args) =>
      wrapToolResult(
        await withAnyIndex("ingest_churn", () =>
          handleIngestChurn(args, opts.root),
        ),
      ),
  );
}

function registerDropBaselineTool(server: McpServer): void {
  server.registerTool(
    "drop_baseline",
    withToolAnnotations("drop_baseline", {
      description:
        "Delete the named baseline. Returns {dropped: <name>} on success or {error} if the name doesn't exist.",
      inputSchema: dropBaselineArgsSchema,
    }),
    async (args) =>
      wrapToolResult(
        await withAnyIndex("drop_baseline", () => handleDropBaseline(args)),
      ),
  );
}

function registerShowTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "show",
    withToolAnnotations("show", {
      description:
        "Look up symbol(s) by exact name or field-qualified `query` search; returns {matches: [{name, kind, file_path, line_start, line_end, signature, ...}], disambiguation?, warning?}. Fast tier: exact `name` (optional `kind`, `in` filters) or `query` with lone `name:Token` (no % wildcard, no other query fields) uses equality index (`name = ?`). Slow tier: `name:` with `%` as wildcard (`name:Auth%`, `name:%Auth`, `name:%Auth%`; `_` is itself), multi-field query, or free text (name LIKE or source_fts with with_fts when indexed — FTS matches file bodies and returns every symbol in matching files). Use `snippet` for source text; use `query` tool for arbitrary SQL.",
      inputSchema: showArgsSchema,
    }),
    async (args) => wrapToolResult(await handleShow(args, opts.root)),
  );
}

function registerSnippetTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "snippet",
    withToolAnnotations("snippet", {
      description:
        "Same lookup tiers as `show` (fast: exact `name` with optional `kind`/`in`, or lone `name:Token` without `%` → equality index; slow: `name:` with `%` as wildcard, multi-field query, or free text with optional `with_fts` — FTS matches file bodies and returns every symbol in matching files) but each match carries `source` (file lines from disk at line_start..line_end) plus `stale` (true when content_hash drifted since indexing — line range may have shifted; agent decides whether to act or re-index) and `missing` (true when file is gone). Returns `{matches, disambiguation?, warning?}`; source/stale/missing are additive fields on each match.",
      inputSchema: snippetArgsSchema,
    }),
    async (args) => wrapToolResult(await handleSnippet(args, opts.root)),
  );
}

function registerAffectedTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "affected",
    withToolAnnotations("affected", {
      description:
        "List test files transitively impacted by changed source files (reverse BFS on `dependencies`). Same preprocessor as `codemap affected` → `affected-tests` recipe. Args: paths (explicit project-relative paths; when set, skips git — `paths: []` is explicit empty, omit paths for git discovery), changed_since (git ref when paths omitted; default HEAD; wins only when paths omitted), test_glob (SQLite GLOB; replaces default suffix globs when set), test_glob_only (when true, return only glob-matched files, excluding test_suites-only files), max_depth (non-negative integer BFS cap). Returns JSON array of {test_path, impact_depth, package_fallback?, actions?} — file paths only; CI composes the runner command. `package_fallback` names an import of an own package that leads to a build or nowhere, so the test counts as dependent on that package as a whole, or on its entry files if all are TypeScript. The last content block, `@codemap/affected_summary`, says whether that list is complete: `terminated_by` is `depth` when max_depth left files unvisited, `unresolved` when an import could not be checked against a deleted file or a package.json could not be read, else `exhausted`.",
      inputSchema: affectedArgsSchema,
    }),
    async (args) => wrapToolResult(await handleAffected(args, opts.root)),
  );
}

function registerImpactTool(server: McpServer): void {
  server.registerTool(
    "impact",
    withToolAnnotations("impact", {
      description:
        "Walk the dependency / calls / imports graph from <target> and return the blast radius. Replaces composing `WITH RECURSIVE` queries by hand. Args: target (symbol name or file path), direction (up|down|both, default both), via (dependencies|calls|imports|all, default all — symbol targets walk calls; file targets walk dependencies+imports; mismatched explicit choices land in skipped_backends), depth (default 3, 0=unbounded but cycle-detected and limit-capped), limit (default 500), in (disambiguate symbol homonyms by defining file — prefix/exact like show), summary (returns target+summary only). Homonym symbols without in union per-defining-file call graphs. Result envelope: {target, direction, via, depth_limit, matches: [{depth, direction, edge, kind, name?, file_path}], summary: {nodes, max_depth_reached, by_kind, terminated_by: 'depth'|'limit'|'exhausted'}, skipped_scope?}.",
      inputSchema: impactArgsSchema,
    }),
    async (args) => wrapToolResult(await handleImpact(args)),
  );
}

function registerTraceTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "trace",
    withToolAnnotations("trace", {
      description:
        "Shortest call path between two symbols plus budget-capped snippets. Composes `call-path` recipe + disk reads (cross-file callee lookup). Args: from, to, max_depth?, via (calls|dependencies|all), budget_chars (adaptive default 15k/10k/6k when omitted; snippet source text only). Returns {from, to, via?, path, snippets, truncated, truncation?, snippets_skipped_reason?}. `truncated` is true when snippet budget hit (`truncation.snippets`); dependency hops omit auto-snippets (`snippets_skipped_reason`). Fall back to `query_recipe` call-path when unsure.",
      inputSchema: traceArgsSchema,
    }),
    async (args) => wrapToolResult(await handleTrace(args, opts.root)),
  );
}

function registerExploreTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "explore",
    withToolAnnotations("explore", {
      description:
        "Callers, callees and neighbouring files of several symbols, with source. Same walk as `impact`. Args: names (non-empty array), depth? (default 1, 0 = unbounded), kind? (of the neighbours), budget_chars? (limits the whole answer; default 45k/30k/18k characters by repo size). Returns {names, rows: [{symbol, name, edge, depth, kind, file_path, line_start, line_end, signature}], snippets, truncated, truncation?, warning?}. Without a definition in the index a row has no kind and names the file of the call. When the answer is cut, `truncation.message` says how much is missing; `impact` lists all callers.",
      inputSchema: exploreArgsSchema,
    }),
    async (args) => wrapToolResult(await handleExplore(args, opts.root)),
  );
}

function registerNodeTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "node",
    withToolAnnotations("node", {
      description:
        "One symbol: its definition (`center`, as in `show`), direct callers and callees (same walk as `impact`), the files around it, and optional source. Args: name, kind? (of the definition), in? (file or folder of the definition), include_snippets (default false), budget_chars? (limits the whole answer; default 45k/30k/18k characters by repo size). Returns {center, neighborhood, snippets, truncated, truncation?, warning?}. When the answer is cut, `truncation.message` says how much is missing; `impact` lists all callers.",
      inputSchema: nodeArgsSchema,
    }),
    async (args) => wrapToolResult(await handleNode(args, opts.root)),
  );
}

function registerApplyTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "apply",
    withToolAnnotations("apply", {
      description:
        "Apply the diff hunks a recipe describes (one per row of {file_path, line_start, before_pattern, after_pattern}) to disk. Substrate-shaped fix executor — recipe SQL is the synthesis surface, codemap executes. Args: recipe (id), params (k=v map for parametrised recipes), dry_run (preview only; phase-1 validates against current disk; no file is written), yes (required for the write path — non-TTY transports always need explicit consent; mutually exclusive with dry_run), force (bypass auto_fixable / apply.autoApplyRecipes gates), until_empty (fixpoint: dry-run probe → apply → reindex touched files → repeat; adds passes + terminated_by), max_passes (cap for until_empty; default 10), commit_message (git add touched files + commit after clean apply; refused before writing when a touched file has uncommitted changes). Result envelope (same shape across modes): {mode: 'dry-run'|'apply', applied: bool, files: [{file_path, rows_applied, warnings?}], conflicts: [{file_path, line_start, before_pattern, actual_at_line, reason}], summary: {files, files_modified, rows, rows_applied, conflicts, files_with_conflicts}}; fixpoint runs add passes + terminated_by ∈ {empty, cap, conflicts, complete}. Q2 (c) all-or-nothing — any conflict aborts the whole run before any file is touched.",
      inputSchema: applyArgsSchema,
    }),
    async (args) => wrapToolResult(await handleApply(args, opts.root)),
  );
}

function registerApplyDiffInputTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "apply_diff_input",
    withToolAnnotations("apply_diff_input", {
      description:
        "Apply a unified diff (git-style `-`/`+` hunks) to disk — same row contract and executor as `apply_rows`, but `diff_text` is parsed into diff rows (CLI twin: codemap apply --diff-input). Args: diff_text, dry_run, yes (required for writes), commit_message (optional git commit after clean apply; refused before writing when a touched file has uncommitted changes). No recipe policy gates.",
      inputSchema: applyDiffInputArgsSchema,
    }),
    async (args) => wrapToolResult(await handleApplyDiffInput(args, opts.root)),
  );
}

function registerApplyRowsTool(server: McpServer, opts: ServerOpts): void {
  server.registerTool(
    "apply_rows",
    withToolAnnotations("apply_rows", {
      description:
        "Apply explicit diff rows (agent-in-the-loop) — same phase-1/2 engine as `apply` but rows are supplied directly instead of from recipe SQL. Args: rows (array of {file_path, line_start, before_pattern, after_pattern}, plus optional if_hash, and signal_id + evidence_hash to anchor a row to a decision surface — an anchored row is refused when its evidence no longer matches the index), dry_run, yes (required for writes).",
      inputSchema: applyRowsArgsSchema,
    }),
    async (args) => wrapToolResult(await handleApplyRows(args, opts.root)),
  );
}

/**
 * Register codemap MCP resources (static URIs + file/symbol/recipe
 * templates). Same payloads as HTTP `GET /resources/{encoded-uri}`. Payloads come from the shared
 * `application/resource-handlers.ts` module — same lazy-cache used by the
 * HTTP transport (`GET /resources/{uri}` in `http-server.ts`). Schema / skill /
 * rule / mcp-instructions memoize per process; recipes / files / symbols read
 * live so recency fields and index mutations under `--watch` stay fresh.
 */
function registerResources(server: McpServer): void {
  registerStaticResource(
    server,
    "recipes",
    "codemap://recipes",
    "Recipe catalog for bundled and project-local recipes. Same JSON array as `codemap recipes --json`, including categories, params, examples and SQL.",
  );
  registerStaticResource(
    server,
    "schema",
    "codemap://schema",
    "DDL of every table in the codemap index (default `.codemap/index.db`; cached after first read from sqlite_schema). Tells the agent what tables and columns exist.",
  );
  registerStaticResource(
    server,
    "skill",
    "codemap://skill",
    "Topic index of the codemap skill (same as `codemap skill`): one line per topic with when to fetch it and how. Fetch one topic at `codemap://skill/<topic>` or the full skill at `codemap://skill/full`.",
  );
  registerStaticResource(
    server,
    "skill-full",
    "codemap://skill/full",
    "Full text of the assembled codemap skill (same as `codemap skill --full`).",
  );
  for (const topic of listSkillTopics()) {
    registerStaticResource(
      server,
      `skill-${topic.id}`,
      `codemap://skill/${topic.id}`,
      `Codemap skill topic \`${topic.id}\`: ${topic.when}`,
    );
  }
  registerStaticResource(
    server,
    "rule",
    "codemap://rule",
    "Full text of the assembled codemap rule (always-on priming for agents in the indexed project).",
  );
  registerStaticResource(
    server,
    "mcp-instructions",
    "codemap://mcp-instructions",
    "MCP initialize tool-selection playbook (operational guidance only; skill topic index in codemap://skill).",
  );

  // codemap://recipes/{id} — one recipe (template form). Payload includes
  // `body` / `source` / `shadows` from the catalog entry — session-start
  // agents check `shadows` to know when a project recipe overrides the
  // documented bundled version.
  server.registerResource(
    "recipe",
    new ResourceTemplate("codemap://recipes/{id}", {
      list: () => ({
        resources: listQueryRecipeCatalog().map((entry) => ({
          uri: `codemap://recipes/${entry.id}`,
          name: entry.id,
          description: entry.description,
          mimeType: "application/json",
        })),
      }),
    }),
    {
      description:
        "Single recipe by id: {id, description, body?, sql, actions?, source, shadows?}. Replaces `codemap query --print-sql <id>` for agents; carries provenance fields so agents see when a project-local recipe overrides a bundled one.",
      mimeType: "application/json",
    },
    (uri, variables) => {
      const id =
        typeof variables.id === "string" ? variables.id : String(variables.id);
      const payload = readResource(`codemap://recipes/${id}`);
      if (payload === undefined) {
        throw new Error(
          `codemap: unknown recipe "${id}". Read codemap://recipes for the catalog.`,
        );
      }
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: payload.mimeType,
            text: payload.text,
          },
        ],
      };
    },
  );

  server.registerResource(
    "file",
    new ResourceTemplate("codemap://files/{+path}", { list: undefined }),
    {
      description:
        "Per-file roll-up: symbols, imports, exports, coverage. Encode `{path}` URI-style. Reads live (no caching).",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const path = decodeURIComponent(
        typeof variables.path === "string"
          ? variables.path
          : String(variables.path),
      );
      const payload = await readResourceGuarded(
        `codemap://files/${encodeURIComponent(path)}`,
      );
      return readTemplateResource(uri.toString(), payload, "file");
    },
  );

  const readSymbol = async (
    uri: URL,
    variables: { [key: string]: string | string[] },
  ) => {
    // The plain template also matches a query it can't split, such as `?in=`.
    if (String(variables.name).includes("?")) {
      return readTemplateResource(
        uri.toString(),
        await readResourceGuarded(uri.toString()),
        "symbol",
      );
    }
    // The SDK passes captures undecoded, and a client may send either form.
    const name = decodeEscapes(String(variables.name));
    const inPath =
      variables.in === undefined
        ? undefined
        : decodeEscapes(String(variables.in));
    const resourceUri =
      inPath !== undefined && inPath.length > 0
        ? `codemap://symbols/${encodeURIComponent(name)}?in=${encodeURIComponent(inPath)}`
        : `codemap://symbols/${encodeURIComponent(name)}`;
    return readTemplateResource(
      uri.toString(),
      await readResourceGuarded(resourceUri),
      "symbol",
    );
  };
  const symbolConfig = {
    description:
      "Symbol lookup by exact name. Returns {matches, disambiguation?} envelope. Optional `?in=<path-prefix>` filter (mirrors `show --in`). Reads live (no caching).",
    mimeType: "application/json",
  };
  server.registerResource(
    "symbol",
    new ResourceTemplate("codemap://symbols/{name}{?in}", { list: undefined }),
    symbolConfig,
    readSymbol,
  );
  server.registerResource(
    "symbol-plain",
    new ResourceTemplate("codemap://symbols/{name}", { list: undefined }),
    symbolConfig,
    readSymbol,
  );
}

function readTemplateResource(
  uri: string,
  payload: ResourcePayload | undefined,
  label: string,
): { contents: Array<{ uri: string; mimeType: string; text: string }> } {
  if (payload === undefined) {
    throw new Error(`codemap: unknown ${label} resource "${uri}".`);
  }
  return {
    contents: [
      {
        uri,
        mimeType: payload.mimeType,
        text: payload.text,
      },
    ],
  };
}

function registerStaticResource(
  server: McpServer,
  name: string,
  uri: string,
  description: string,
): void {
  server.registerResource(name, uri, { description }, async () => {
    const payload = await readResourceGuarded(uri);
    if (payload === undefined) {
      throw new Error(`codemap: internal — resource "${uri}" not registered.`);
    }
    return {
      contents: [{ uri, mimeType: payload.mimeType, text: payload.text }],
    };
  });
}

/**
 * Bootstrap codemap once at server boot — config + resolver + DB access
 * all become module-level state. Tool handlers then call into the
 * pre-initialized stack on every request without re-bootstrapping.
 */
async function bootstrapForMcp(opts: ServerOpts): Promise<void> {
  const user = await loadUserConfig(opts.root, opts.configFile, {
    stateDir: opts.stateDir,
  });
  initCodemap(
    resolveCodemapConfig(opts.root, user, { stateDir: opts.stateDir }),
  );
  configureResolver(getProjectRoot(), getTsconfigPath());
}

const FIRST_RUN_DELAY_MS = 100;

/** Initialize `instructions` for `runMcpServer` — honors `opts.instructions` when set. */
export async function resolveMcpInitializeInstructions(
  opts: Pick<ServerOpts, "instructions">,
): Promise<string> {
  if (opts.instructions !== undefined) return opts.instructions;
  if (!hasUsableIndex("full")) return assembleMcpInstructions();
  try {
    const { openDb, closeDb } = await import("../db");
    const db = openDb();
    try {
      return assembleMcpInstructions(
        buildMcpInstructionsCodebaseMapAppendix(db, getProjectRoot()),
      );
    } finally {
      closeDb(db, { readonly: true });
    }
  } catch {
    return assembleMcpInstructions();
  }
}

/**
 * Starts the MCP server over stdio. Resolves on client disconnect
 * (`session-lifecycle.ts`). Logs to stderr per MCP convention.
 */
export async function runMcpServer(opts: ServerOpts): Promise<void> {
  await bootstrapForMcp(opts);

  let watchSession: ManagedWatchSession | undefined;
  if (opts.watch === true) {
    // eslint-disable-next-line no-console -- intentional bootstrap log on stderr
    console.error("codemap mcp: --watch enabled, booting file watcher...");
    watchSession = createManagedWatchSession({
      root: getProjectRoot(),
      excludeDirNames: getExcludeDirNames(),
      include: getCodemapConfig().include,
      recipesWatchPrefix: resolveRecipesWatchPrefix(getProjectRoot()),
      debounceMs: opts.debounceMs ?? DEFAULT_DEBOUNCE_MS,
      onPrime: async () => {
        try {
          await createPrimeIndex({ quiet: false, label: "codemap mcp" })();
        } finally {
          warnIndexFreshnessToStderr("codemap mcp", {});
        }
      },
      onChange: createReindexOnChange({
        quiet: false,
        label: "codemap mcp",
      }),
    });
  }

  const instructions = await resolveMcpInitializeInstructions(opts);

  const server = createMcpServer({ ...opts, instructions });
  const transport = new StdioServerTransport();

  startServerIndexing();
  await server.connect(transport);
  // The client gets its first answers before index work takes the event loop.
  setFirstIndexRun(
    (async () => {
      await delay(FIRST_RUN_DELAY_MS, undefined, {
        signal: serverStopSignal(),
      });
      if (watchSession === undefined) warnIndexFreshnessToStderr("codemap mcp");
      else await watchSession.acquireClient();
    })(),
  );

  let shuttingDown = false;
  await new Promise<void>((resolve) => {
    const shutdown = (reason: string): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      // eslint-disable-next-line no-console -- intentional shutdown log on stderr
      console.error(`codemap mcp: ${reason}, shutting down...`);
      disconnectMonitor.dispose();
      void (async () => {
        try {
          await server.close();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // eslint-disable-next-line no-console -- intentional shutdown-error log
          console.error(`codemap mcp: server close failed — ${msg}`);
        }
        await stopServerIndexing();
        if (watchSession !== undefined) {
          try {
            await watchSession.forceStop();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // eslint-disable-next-line no-console -- intentional shutdown-error log
            console.error(`codemap mcp: watcher stop failed — ${msg}`);
          }
        }
        resolve();
      })();
    };

    transport.onclose = () => {
      shutdown("transport closed");
    };

    const disconnectMonitor = createStdioDisconnectMonitor((reason) => {
      shutdown(reason);
    });

    process.once("SIGINT", () => {
      shutdown("SIGINT");
    });
    process.once("SIGTERM", () => {
      shutdown("SIGTERM");
    });
  });
}
