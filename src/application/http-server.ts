import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { ZodType } from "zod";

import { loadUserConfig, resolveCodemapConfig } from "../config";
import { configureResolver } from "../resolver";
import {
  getExcludeDirNames,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
  getCodemapConfig,
} from "../runtime";
import { asciiHeaderValue, httpNotes } from "./answer-notes";
import { CHANGE_FACTS } from "./change-facts-name";
import {
  readCheapIndexFreshness,
  resolveTransportIndexFreshness,
  warnIndexFreshnessToStderr,
} from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import { MCP_TOOL_NAMES } from "./mcp-tool-allowlist";
import type { McpToolName } from "./mcp-tool-allowlist";
import { buildHttpToolCatalogEntry } from "./mcp-tool-annotations";
import { withQueryFreshness } from "./query-freshness";
import { buildRecipeScope } from "./query-recipes";
import { listResources, readResourceGuarded } from "./resource-handlers";
import { readsChurn } from "./scoped-index";
import {
  assertServeBindRequiresToken,
  isLoopbackHost,
  normalizeServeBindHost,
} from "./serve-bind-policy";
import {
  INDEX_RETRY_AFTER_SECONDS,
  beforeFirstIndexRun,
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
  changesArgsSchema,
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
  handleChanges,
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
  answerPreparedRecipe,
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

export interface HttpServerOpts {
  version: string;
  root: string;
  configFile?: string | undefined;
  stateDir?: string | undefined;
  host: string;
  port: number;
  token: string | undefined;
  watch?: boolean;
  debounceMs?: number;
  managedWatchSession?: ManagedWatchSession;
}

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
      excludeTrackedDirNames: getCodemapConfig().excludeTrackedDirNames,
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
    resolveCodemapConfig(opts.root, user, {
      stateDir: opts.stateDir,
      configFile: opts.configFile,
    }),
  );
  configureResolver(getProjectRoot(), getTsconfigPath());
}

export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: HttpServerOpts,
): Promise<void> {
  const baseHost =
    opts.host.includes(":") && !opts.host.startsWith("[")
      ? `[${opts.host}]`
      : opts.host;
  const url = new URL(req.url ?? "/", `http://${baseHost}:${opts.port}`);
  const method = req.method ?? "GET";
  const path = url.pathname;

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

  const session = opts.managedWatchSession;
  if (session !== undefined && session.clientCount() === 0) {
    setFirstIndexRun(session.acquireClient());
    return beforeFirstIndexRun(() => dispatchRequest(req, res, opts, url));
  }
  return dispatchRequest(req, res, opts, url);
}

async function dispatchRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: HttpServerOpts,
  url: URL,
): Promise<void> {
  const method = req.method ?? "GET";
  const path = url.pathname;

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
    return dispatchTool(req, res, name as McpToolName, opts);
  }

  return writeJson(
    res,
    404,
    { error: `codemap serve: no route for ${method} ${path}.` },
    opts.version,
  );
}

export const DEFAULT_BODY_MAX_BYTES = 1024 * 1024;
export const VERIFY_BODY_MAX_BYTES = 16 * 1024 * 1024;

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_BODY_MAX_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const chunks: Buffer[] = [];
  let receivedBytes = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    receivedBytes += buf.length;
    if (receivedBytes > maxBytes) {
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
  if (result.ok) {
    for (const [name, value] of httpNotes(result)) {
      const existing = res.getHeader(name);
      res.setHeader(
        name,
        typeof existing === "string" && existing.length > 0
          ? `${existing}; ${value}`
          : value,
      );
    }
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

async function dispatchTool(
  req: IncomingMessage,
  res: ServerResponse,
  name: McpToolName,
  opts: HttpServerOpts,
): Promise<void> {
  const body = await readJsonBody(
    req,
    name === "verify" ? VERIFY_BODY_MAX_BYTES : DEFAULT_BODY_MAX_BYTES,
  );
  if (!body.ok) return writeJson(res, 400, { error: body.error }, opts.version);
  const args = body.value as Record<string, unknown>;

  let result: PreparedToolResult;
  switch (name) {
    case "query": {
      const r = validate(queryArgsSchema, args, "query");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await withPreparedQuery(
        () => handleQuery(r.value, opts.root),
        undefined,
        readsChurn(r.value),
      );
      break;
    }
    case "query_recipe": {
      const r = validate(queryRecipeArgsSchema, args, "query_recipe");
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await answerPreparedRecipe(r.value, opts.root);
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
          : buildRecipeScope(r.value.recipe, r.value.params, opts.root),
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
    case CHANGE_FACTS: {
      const r = validate(changesArgsSchema, args, CHANGE_FACTS);
      if (!r.ok) return writeJson(res, 400, { error: r.error }, opts.version);
      result = await handleChanges(r.value, opts.root);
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
      const unreachable: never = name;
      return writeJson(
        res,
        500,
        {
          error: `codemap serve: internal — tool "${String(unreachable)}" not dispatched.`,
        },
        opts.version,
      );
    }
  }
  return writeToolResult(res, result, opts.version);
}

function validate<T>(
  schema: ZodType<T>,
  value: unknown,
  toolName: string,
): { ok: true; value: T } | { ok: false; error: string } {
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issues = parsed.error.issues
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
  return {
    ok: false,
    error: `codemap serve: invalid args for tool "${toolName}" — ${issues}`,
  };
}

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
