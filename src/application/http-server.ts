import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";
import type { ZodRawShape } from "zod";

import { loadUserConfig, resolveCodemapConfig } from "../config";
import { configureResolver } from "../resolver";
import {
  getExcludeDirNames,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
  getCodemapConfig,
} from "../runtime";
import {
  readCheapIndexFreshness,
  resolveTransportIndexFreshness,
  warnIndexFreshnessToStderr,
} from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import { MCP_TOOL_NAMES } from "./mcp-tool-allowlist";
import { buildHttpToolCatalogEntry } from "./mcp-tool-annotations";
import { withQueryFreshness } from "./query-freshness";
import { buildRecipeScope } from "./query-recipes";
import { listResources, readResourceGuarded } from "./resource-handlers";
import {
  assertServeBindRequiresToken,
  isLoopbackHost,
  normalizeServeBindHost,
} from "./serve-bind-policy";
import {
  INDEX_RETRY_AFTER_SECONDS,
  setFirstIndexRun,
  startServerIndexing,
  stopServerIndexing,
} from "./server-indexing";
import { createManagedWatchSession } from "./session-lifecycle";
import type { ManagedWatchSession } from "./session-lifecycle";
import {
  affectedArgsSchema,
  withAnyIndex,
  indexErrorStatus,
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
  exploreArgsSchema,
  handleApply,
  handleApplyDiffInput,
  handleApplyRows,
  handleAudit,
  handleAffected,
  handleContext,
  handleDropBaseline,
  handleIngestChurn,
  handleIngestCoverage,
  handleExplore,
  handleImpact,
  handleNode,
  handleTrace,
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
  nodeArgsSchema,
  traceArgsSchema,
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
 * HTTP server engine — same tool taxonomy as `application/mcp-server.ts`,
 * exposed over `POST /tool/{name}` for non-MCP consumers (CI scripts, IDE
 * plugins that don't speak MCP). Tool bodies live in `tool-handlers.ts`
 * — both transports dispatch the same pure handlers.
 *
 * Loopback default (`127.0.0.1:7878`). Bare `node:http` (no Express /
 * Fastify) keeps the dep surface minimal and runs on Bun + Node alike.
 *
 * See [`docs/architecture.md` § HTTP wiring](../../docs/architecture.md#cli-usage).
 */

export interface HttpServerOpts {
  version: string;
  root: string;
  configFile?: string | undefined;
  stateDir?: string | undefined;
  host: string;
  port: number;
  /** Bearer token; if undefined the server skips auth. */
  token: string | undefined;
  /**
   * If true, boot an in-process file watcher (chokidar via
   * `runWatchLoop`) so the server's tools always read live data. Drains
   * pending events on shutdown. See [`docs/architecture.md` § Watch wiring](../../docs/architecture.md#cli-usage).
   */
  watch?: boolean;
  /** Coalesce burst events into one reindex after `debounceMs` of quiet. Only meaningful when `watch: true`. */
  debounceMs?: number;
  /** Injected by `runHttpServer` or tests. */
  managedWatchSession?: ManagedWatchSession;
}

/**
 * Bootstrap codemap once at server boot, then attach a long-running HTTP
 * listener. Resolves on SIGINT / SIGTERM (drains in-flight + closes
 * listener). Errors thrown during boot propagate; per-request errors map
 * to JSON `{"error": "..."}` with appropriate status codes.
 */
export async function runHttpServer(opts: HttpServerOpts): Promise<void> {
  const bindHost = normalizeServeBindHost(opts.host);
  assertServeBindRequiresToken(bindHost, opts.token);
  await bootstrapForServe(opts);
  startServerIndexing();

  let managedWatchSession: ManagedWatchSession | undefined;
  if (opts.watch === true) {
    managedWatchSession = createManagedWatchSession({
      root: getProjectRoot(),
      excludeDirNames: getExcludeDirNames(),
      include: getCodemapConfig().include,
      recipesWatchPrefix: resolveRecipesWatchPrefix(getProjectRoot()),
      debounceMs: opts.debounceMs ?? DEFAULT_DEBOUNCE_MS,
      onPrime: async () => {
        try {
          await createPrimeIndex({ quiet: false, label: "codemap serve" })();
        } finally {
          warnIndexFreshnessToStderr("codemap serve", {});
        }
      },
      onChange: createReindexOnChange({
        quiet: false,
        label: "codemap serve",
      }),
    });
  }

  const serveOpts: HttpServerOpts = {
    ...opts,
    host: bindHost,
    managedWatchSession,
  };

  const server = createServer((req, res) => {
    handleRequest(req, res, serveOpts).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      writeJson(res, 500, { error: msg }, opts.version);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, bindHost, () => {
      // eslint-disable-next-line no-console -- intentional bootstrap log on stderr
      console.error(
        `codemap serve: listening on http://${bindHost}:${opts.port}` +
          (opts.token !== undefined ? " (auth: Bearer)" : "") +
          (opts.watch === true ? " (watch: on)" : ""),
      );
      resolve();
    });
  });

  if (managedWatchSession === undefined) {
    warnIndexFreshnessToStderr("codemap serve");
  }

  await new Promise<void>((resolve) => {
    const shutdown = (signal: string) => {
      // eslint-disable-next-line no-console -- intentional shutdown log on stderr
      console.error(`codemap serve: ${signal} received, shutting down...`);
      const closeServer = (): void => {
        server.close(() => resolve());
      };
      if (managedWatchSession !== undefined) {
        void stopServerIndexing()
          .then(() => managedWatchSession.forceStop())
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            // eslint-disable-next-line no-console -- intentional shutdown-error log
            console.error(`codemap serve: watcher stop failed — ${msg}`);
          })
          .finally(closeServer);
      } else {
        void stopServerIndexing().finally(closeServer);
      }
    };
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
  });
}

async function bootstrapForServe(opts: HttpServerOpts): Promise<void> {
  const user = await loadUserConfig(opts.root, opts.configFile, {
    stateDir: opts.stateDir,
  });
  initCodemap(
    resolveCodemapConfig(opts.root, user, { stateDir: opts.stateDir }),
  );
  configureResolver(getProjectRoot(), getTsconfigPath());
}

/**
 * Top-level request dispatch. Routes:
 *
 * - `GET  /health`               → 200 `{ok: true, version}` (auth-exempt)
 * - `GET  /tools`                → 200 `{tools: [...]}` (catalog)
 * - `POST /tool/{name}`          → tool handler (Tracer 3+)
 * - `GET  /resources/{uri}`      → MCP resource mirror (Tracer 6)
 * - any other                    → 404 `{error}`
 */
/**
 * Top-level request dispatcher. Exported so tests can attach it to their
 * own `createServer(...)` without going through the SIGINT-awaiting
 * `runHttpServer`. Production code calls `runHttpServer` instead.
 */
export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: HttpServerOpts,
): Promise<void> {
  // IPv6 literals (`::1`, `::`) must be bracketed in URLs per RFC 3986;
  // `new URL("/", "http://::1:7878")` throws otherwise.
  const baseHost =
    opts.host.includes(":") && !opts.host.startsWith("[")
      ? `[${opts.host}]`
      : opts.host;
  const url = new URL(req.url ?? "/", `http://${baseHost}:${opts.port}`);
  const method = req.method ?? "GET";
  const path = url.pathname;

  // CSRF + DNS-rebinding guard — runs BEFORE every other check (including
  // the auth-exempt /health) so a malicious local webpage can't even probe
  // for liveness. See `csrfCheck` for the threat model.
  // Use the socket's actual local port (not opts.port) — when bound to
  // port 0 the OS picks one, and the configured opts.port stays 0. The
  // request socket always knows the real port it accepted on.
  const actualPort = req.socket.localPort ?? opts.port;
  const csrfReason = csrfCheck(req, opts.host, actualPort);
  if (csrfReason !== undefined) {
    return writeJson(
      res,
      403,
      { error: `codemap serve: ${csrfReason}` },
      opts.version,
    );
  }

  // Liveness probe — auth-exempt; no watch client (a probe must not start chokidar).
  if (method === "GET" && path === "/health") {
    const freshness = readCheapIndexFreshness();
    applyIndexFreshnessHeaders(res, freshness);
    return writeJson(
      res,
      200,
      {
        ok: true,
        version: opts.version,
        ...(freshness !== null ? { index_freshness: freshness } : {}),
      },
      opts.version,
    );
  }

  // Auth (Tracer 5 will enforce; here we plumb the check shape).
  if (opts.token !== undefined) {
    const auth = req.headers["authorization"];
    if (auth !== `Bearer ${opts.token}`) {
      return writeJson(
        res,
        401,
        {
          error:
            "codemap serve: missing or invalid Authorization: Bearer <token>.",
        },
        opts.version,
      );
    }
  }

  // One client for the life of the server: closing the watcher between requests
  // blocked every request for 40 s on a 6,000-file project.
  const session = opts.managedWatchSession;
  if (session !== undefined && session.clientCount() === 0) {
    setFirstIndexRun(session.acquireClient());
  }

  if (method === "GET" && path === "/tools") {
    return writeJson(
      res,
      200,
      { tools: MCP_TOOL_NAMES.map((name) => buildHttpToolCatalogEntry(name)) },
      opts.version,
    );
  }

  if (method === "GET" && path === "/resources") {
    return writeJson(res, 200, { resources: listResources() }, opts.version);
  }

  if (method === "GET" && path.startsWith("/resources/")) {
    // URI is percent-encoded after /resources/ — decode then dispatch.
    // Single decodeURIComponent: tests pass the slash-bearing form
    // (e.g. /resources/codemap%3A%2F%2Frecipes%2Ffan-out → codemap://recipes/fan-out).
    const encoded = path.slice("/resources/".length);
    let uri: string;
    try {
      uri = decodeURIComponent(encoded);
    } catch {
      return writeJson(
        res,
        400,
        { error: `codemap serve: invalid percent-encoding in resource URI.` },
        opts.version,
      );
    }
    let payload: Awaited<ReturnType<typeof readResourceGuarded>>;
    try {
      payload = await readResourceGuarded(uri);
    } catch (error) {
      const status = indexErrorStatus(error);
      if (status === 500) throw error;
      return writeJson(
        res,
        status,
        { error: (error as Error).message },
        opts.version,
      );
    }
    if (payload === undefined) {
      return writeJson(
        res,
        404,
        {
          error: `codemap serve: unknown resource "${uri}". GET /resources for the catalog.`,
        },
        opts.version,
      );
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", payload.mimeType);
    res.setHeader("X-Codemap-Version", opts.version);
    res.end(payload.text);
    return;
  }

  if (method === "POST" && path.startsWith("/tool/")) {
    const name = path.slice("/tool/".length);
    if (!(MCP_TOOL_NAMES as readonly string[]).includes(name)) {
      return writeJson(
        res,
        404,
        {
          error: `codemap serve: unknown tool "${name}". GET /tools for the catalog.`,
        },
        opts.version,
      );
    }
    return dispatchTool(req, res, name, opts);
  }

  return writeJson(
    res,
    404,
    { error: `codemap serve: no route for ${method} ${path}.` },
    opts.version,
  );
}

/**
 * Request-body caps. `verify` carries a whole inline surface — about 2,700
 * rows clear the default 1 MiB cap — so it gets its own fixed 16 MiB cap.
 * Every other route keeps 1 MiB. Real payloads (recipes, baselines) are
 * otherwise well under 100 KiB.
 */
export const DEFAULT_BODY_MAX_BYTES = 1024 * 1024;
export const VERIFY_BODY_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Read the full request body (JSON-encoded) and parse it. Returns the
 * parsed object on success, or an error envelope on parse failure /
 * empty body. Caller decides whether empty body is OK (some tools take
 * `{}` legitimately — `list_baselines`). The cap counts bytes as chunks
 * arrive — before any buffering is parsed — so it bites equally with or
 * without a `Content-Length` (chunked bodies included).
 */
async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_BODY_MAX_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > maxBytes) {
      req.resume();
      return {
        ok: false,
        error: `codemap serve: request body exceeds ${maxBytes} bytes.`,
      };
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `codemap serve: invalid JSON body: ${msg}` };
  }
}

/**
 * Translate a tool's {@link PreparedToolResult} into an HTTP response. JSON
 * payloads serialize as `application/json`; sarif payloads use
 * `application/sarif+json`; annotations use `text/plain`. Errors map to
 * 4xx / 5xx with `{"error": "..."}` (same shape `codemap query --json`
 * prints on failure — agents and CLI consumers unwrap identically).
 */
function applyIndexFreshnessHeaders(
  res: ServerResponse,
  freshness: IndexFreshness | null,
): void {
  if (freshness === null) return;
  res.setHeader(
    "X-Codemap-Pending-Sync",
    freshness.pending_sync ? "true" : "false",
  );
  res.setHeader(
    "X-Codemap-Commit-Drift",
    freshness.commit_drift ? "true" : "false",
  );
  if (freshness.warning !== null) {
    res.setHeader("X-Codemap-Warning", asciiHeaderValue(freshness.warning));
  }
}

// Escape unsafe characters and literal percent signs so the header can be decoded.
function asciiHeaderValue(value: string): string {
  return value
    .toWellFormed()
    .replace(/[^ -~]|%/gu, (character) => encodeURIComponent(character));
}

function writeToolResult(
  res: ServerResponse,
  result: PreparedToolResult,
  version: string,
): void {
  const freshness = result.freshnessSettled
    ? (result.queryFreshness ?? null)
    : (result.queryFreshness ??
      (result.ok
        ? result.format === "json"
          ? resolveTransportIndexFreshness(result.payload)
          : readCheapIndexFreshness()
        : null));
  applyIndexFreshnessHeaders(res, freshness);
  if (result.queryFreshness?.auto_indexed) {
    res.setHeader(
      "X-Codemap-Auto-Indexed",
      JSON.stringify(result.queryFreshness.auto_indexed),
    );
  }
  if (result.ok && result.format === "json" && result.warning !== undefined) {
    res.setHeader("X-Codemap-Graph-Warning", asciiHeaderValue(result.warning));
  }
  if (
    result.ok &&
    result.format === "json" &&
    result.generalWarning !== undefined
  ) {
    const existing = res.getHeader("X-Codemap-Warning");
    const general = asciiHeaderValue(result.generalWarning);
    res.setHeader(
      "X-Codemap-Warning",
      typeof existing === "string" && existing.length > 0
        ? `${existing}; ${general}`
        : general,
    );
  }
  if (
    result.ok &&
    result.format === "json" &&
    result.affectedSummary !== undefined
  ) {
    res.setHeader(
      "X-Codemap-Affected-Summary",
      asciiHeaderValue(JSON.stringify(result.affectedSummary)),
    );
  }

  if (!result.ok) {
    return writeJson(
      res,
      result.status ?? 400,
      { error: result.error, index_freshness: result.queryFreshness },
      version,
    );
  }
  if (result.format === "json") {
    return writeJson(
      res,
      200,
      withQueryFreshness(result.payload, result.queryFreshness ?? null),
      version,
    );
  }
  res.statusCode = 200;
  const jsonPayload =
    result.format === "sarif"
      ? "application/sarif+json"
      : result.format === "diff-json" ||
          result.format === "codeclimate" ||
          (result.format === "badge" && result.badgeStyle === "json")
        ? "application/json; charset=utf-8"
        : "text/plain; charset=utf-8";
  res.setHeader("Content-Type", jsonPayload);
  res.setHeader("X-Codemap-Version", version);
  res.end(result.payload);
}

/**
 * Dispatch a `POST /tool/{name}` request to the matching pure handler.
 * Validates the body is JSON; tool-specific schema validation lives in
 * the handler (mirrors MCP — Zod-validated at the SDK layer there, by
 * the wrapper here).
 */
async function dispatchTool(
  req: IncomingMessage,
  res: ServerResponse,
  name: string,
  opts: HttpServerOpts,
): Promise<void> {
  const body = await readJsonBody(
    req,
    name === "verify" ? VERIFY_BODY_MAX_BYTES : DEFAULT_BODY_MAX_BYTES,
  );
  if (!body.ok) return writeJson(res, 400, { error: body.error }, opts.version);
  const args = body.value as Record<string, unknown>;

  // Per-tool dispatch. Each branch validates the body against the
  // tool's exported Zod schema (same schema MCP uses via inputSchema)
  // and short-circuits to 400 on validation failure — HTTP boundary
  // matches MCP's contract instead of letting handlers fail deep with
  // generic errors. Schemas are `ZodRawShape` (record of Zod fields),
  // so wrap with `z.object(...)` before `.safeParse(...)`.
  let result: PreparedToolResult;
  switch (name) {
    case "query": {
      const r = validate(queryArgsSchema, args, "query");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withPreparedQuery(() => handleQuery(r.value, opts.root));
      break;
    }
    case "query_recipe": {
      const r = validate(queryRecipeArgsSchema, args, "query_recipe");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withPreparedQuery(
        () => handleQueryRecipe(r.value, opts.root),
        buildRecipeScope(r.value.recipe, r.value.params),
      );
      break;
    }
    case "query_batch": {
      const r = validate(queryBatchArgsSchema, args, "query_batch");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withPreparedQuery(() =>
        handleQueryBatch(r.value, opts.root),
      );
      break;
    }
    case "decision_surface": {
      const r = validate(decisionSurfaceArgsSchema, args, "decision_surface");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withPreparedQuery(
        () => handleDecisionSurface(r.value, opts.root),
        r.value.recipe === undefined
          ? undefined
          : buildRecipeScope(r.value.recipe, r.value.params),
      );
      break;
    }
    case "verify": {
      const r = validate(verifyArgsSchema, args, "verify");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withPreparedQuery(() => handleVerify(r.value));
      break;
    }
    case "gate": {
      const r = validate(gateArgsSchema, args, "gate");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withPreparedGate(r.value);
      break;
    }
    case "audit": {
      const r = validate(auditArgsSchema, args, "audit");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleAudit(r.value);
      break;
    }
    case "context": {
      const r = validate(contextArgsSchema, args, "context");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleContext(r.value);
      break;
    }
    case "validate": {
      const r = validate(validateArgsSchema, args, "validate");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleValidate(r.value);
      break;
    }
    case "show": {
      const r = validate(showArgsSchema, args, "show");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleShow(r.value, opts.root);
      break;
    }
    case "snippet": {
      const r = validate(snippetArgsSchema, args, "snippet");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleSnippet(r.value, opts.root);
      break;
    }
    case "impact": {
      const r = validate(impactArgsSchema, args, "impact");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleImpact(r.value);
      break;
    }
    case "affected": {
      const r = validate(affectedArgsSchema, args, "affected");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleAffected(r.value, opts.root);
      break;
    }
    case "trace": {
      const r = validate(traceArgsSchema, args, "trace");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleTrace(r.value, opts.root);
      break;
    }
    case "explore": {
      const r = validate(exploreArgsSchema, args, "explore");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleExplore(r.value, opts.root);
      break;
    }
    case "node": {
      const r = validate(nodeArgsSchema, args, "node");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleNode(r.value, opts.root);
      break;
    }
    case "apply": {
      const r = validate(applyArgsSchema, args, "apply");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleApply(r.value, opts.root);
      break;
    }
    case "apply_rows": {
      const r = validate(applyRowsArgsSchema, args, "apply_rows");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleApplyRows(r.value, opts.root);
      break;
    }
    case "apply_diff_input": {
      const r = validate(applyDiffInputArgsSchema, args, "apply_diff_input");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleApplyDiffInput(r.value, opts.root);
      break;
    }
    case "save_baseline": {
      const r = validate(saveBaselineArgsSchema, args, "save_baseline");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withPreparedQuery(() =>
        handleSaveBaseline(r.value, opts.root),
      );
      break;
    }
    case "list_baselines": {
      const r = validate(listBaselinesArgsSchema, args, "list_baselines");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withAnyIndex("list_baselines", handleListBaselines);
      break;
    }
    case "drop_baseline": {
      const r = validate(dropBaselineArgsSchema, args, "drop_baseline");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withAnyIndex("drop_baseline", () =>
        handleDropBaseline(r.value),
      );
      break;
    }
    case "ingest_coverage": {
      const r = validate(ingestCoverageArgsSchema, args, "ingest_coverage");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withAnyIndex("ingest_coverage", () =>
        handleIngestCoverage(r.value, opts.root),
      );
      break;
    }
    case "ingest_churn": {
      const r = validate(ingestChurnArgsSchema, args, "ingest_churn");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withAnyIndex("ingest_churn", () =>
        handleIngestChurn(r.value, opts.root),
      );
      break;
    }
    default: {
      // Reachable only if MCP_TOOL_NAMES gains an entry without a switch arm —
      // the route guard above catches user-typed unknown names.
      return writeJson(
        res,
        500,
        {
          error: `codemap serve: internal — tool "${name}" not dispatched.`,
        },
        opts.version,
      );
    }
  }
  return writeToolResult(res, result, opts.version);
}

/**
 * Wrap a tool's `ZodRawShape` (record of `key: ZodType`) with `z.object`
 * and parse the request body. On failure, format every Zod issue as
 * `<path>: <message>` joined with `; ` for a single-line error suitable
 * for the `{"error": "..."}` HTTP response. Same format `mcp-server.ts`
 * gets for free via the SDK's `inputSchema` validation.
 */
function validate<T extends ZodRawShape>(
  shape: T,
  value: unknown,
  toolName: string,
): { ok: true; value: z.infer<z.ZodObject<T>> } | { ok: false; error: string } {
  const parsed = z.object(shape).safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issues = parsed.error.issues
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
  return {
    ok: false,
    error: `codemap serve: invalid args for tool "${toolName}" — ${issues}`,
  };
}

/**
 * Reject requests likely to be browser-driven CSRF or DNS-rebinding
 * attempts. Defense-in-depth — runs before every route, including the
 * auth-exempt `/health`, so a malicious local webpage can't even probe.
 *
 * **Threat model.** A developer runs `codemap serve` on `127.0.0.1:7878`.
 * While the developer's browser is on `evil.com`, JS on that page can
 * issue `fetch('http://127.0.0.1:7878/tool/save_baseline', {method: 'POST', body: '{...}'})`.
 * The browser sends the request (CORS only blocks the *response* from
 * being read by JS — the request itself reaches us and any side effect
 * executes). For state-changing tools (`save_baseline`, `drop_baseline`,
 * `ingest_coverage`, `ingest_churn`) this lets a malicious page mutate the developer's
 * `.codemap/index.db`.
 *
 * DNS rebinding extends the same attack: `evil.com` resolves to
 * `127.0.0.1` after page load; the browser sends `Host: evil.com:7878`
 * to our loopback listener.
 *
 * **Defenses (in order):**
 *
 * 1. **`Sec-Fetch-Site`** — modern browsers always send this on every
 *    request. Reject `cross-site` / `same-site` (would-be CSRF).
 *    Non-browser clients (curl, fetch from Node, MCP hosts, CI scripts)
 *    don't send it, so they pass.
 * 2. **`Host` header** — when bound to loopback, only accept the literal
 *    loopback names (`127.0.0.1` / `localhost` / `[::1]` + the configured
 *    port). Defends DNS rebinding. Skipped when the user explicitly opted
 *    in to a non-loopback bind via `--host 0.0.0.0` / a real IP — the
 *    Host header could legitimately be any hostname that resolves to
 *    that interface.
 * 3. **`Origin`** — fallback for older browsers that don't send
 *    `Sec-Fetch-Site`. Browsers send `Origin` on every non-GET request
 *    (and most GETs); non-browser clients don't. Reject if present,
 *    including the opaque value `null` (file://, sandboxed contexts).
 *
 * Returns a reason string (becomes the 403 body) or `undefined` to allow.
 */
function csrfCheck(
  req: IncomingMessage,
  host: string,
  port: number,
): string | undefined {
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite === "cross-site" || fetchSite === "same-site") {
    return `cross-origin request rejected (Sec-Fetch-Site: ${String(fetchSite)}). codemap serve does not accept browser-driven cross-origin requests.`;
  }

  if (isLoopbackHost(host)) {
    const hostHeader = req.headers.host;
    if (hostHeader !== undefined) {
      const allowed = new Set([
        `127.0.0.1:${port}`,
        `localhost:${port}`,
        `[::1]:${port}`,
        `${host}:${port}`,
      ]);
      if (!allowed.has(hostHeader)) {
        return `unexpected Host header "${hostHeader}" (possible DNS rebinding) — loopback bind only accepts 127.0.0.1:${port} / localhost:${port} / [::1]:${port}.`;
      }
    }
  }

  const origin = req.headers.origin;
  if (origin !== undefined && origin !== "") {
    return `cross-origin request rejected (Origin: ${origin}). codemap serve does not accept browser-driven cross-origin requests.`;
  }

  return undefined;
}

/**
 * Write a JSON response with the standard `Content-Type` + version header.
 * Centralised so every response (success, error, 404, etc.) shapes the
 * same way.
 */
function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  version: string,
): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("X-Codemap-Version", version);
  if (status === 503) res.setHeader("Retry-After", INDEX_RETRY_AFTER_SECONDS);
  res.end(JSON.stringify(body));
}
