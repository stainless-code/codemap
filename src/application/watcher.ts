import { lstatSync, unwatchFile, watchFile } from "node:fs";
import type { Stats } from "node:fs";
import { extname, join, posix, relative, resolve, sep } from "node:path";

import type { FSWatcher } from "chokidar";

import { DEFAULT_INCLUDE_PATTERNS } from "../config";
import { closeDb, openDb } from "../db";
import type { CodemapDatabase } from "../db";
import { chokidar } from "../lazy-packages";
import { getCodemapConfig, getProjectRoot, getStateDir } from "../runtime";
import { createBusyPaths } from "./busy-paths";
import { findOuterIgnoreFiles, includeExtensionMatcher } from "./git-tree";
import { hasIndexTables } from "./index-coverage";
import { keepIncludedFiles } from "./index-engine";
import { hasUsableIndex } from "./index-guard";
import { createNativeBackend } from "./native-watch-backend";
import {
  rebuildOutdatedIndex,
  refreshStaleIndex,
  refreshStaleIndexHere,
  runCodemapIndex,
} from "./run-index";
import {
  isBeforeFirstIndexRun,
  isServerIndexing,
  serverStopSignal,
} from "./server-indexing";
import { STATE_DIR_DEFAULT } from "./state-dir";

/**
 * `codemap watch` engine — keeps `.codemap/index.db` fresh on file edits so
 * every CLI / MCP / HTTP query reads live data without a per-request
 * reindex prelude. See [`docs/architecture.md` § Watch wiring](../../docs/architecture.md#cli-usage).
 *
 * **Layering:** two file-watcher backends. macOS and Windows watch the whole
 * tree with one system handle (`native-watch-backend.ts`); chokidar serves the
 * other systems. On macOS chokidar keeps one file open per watched file, and a
 * process with more than 10,240 open files can't start `git`. All other
 * pieces (debouncer, path filter, lifecycle) are pure transport-
 * agnostic helpers that the CLI shell + `serve --watch` / `mcp --watch`
 * embeds wrap.
 */

const matchesDefaultInclude = includeExtensionMatcher(DEFAULT_INCLUDE_PATTERNS);

/** Default project-recipes prefix when runtime is not initialised. */
export const DEFAULT_RECIPES_WATCH_PREFIX = `${STATE_DIR_DEFAULT}/recipes/`;

/**
 * Project-root-relative POSIX prefix for `<state-dir>/recipes/` edits
 * the watcher should react to. Uses `getStateDir()` when the runtime
 * root matches `projectRoot`; otherwise falls back to `.codemap/recipes/`.
 */
export function resolveRecipesWatchPrefix(projectRoot: string): string {
  try {
    if (resolve(getProjectRoot()) !== resolve(projectRoot)) {
      return DEFAULT_RECIPES_WATCH_PREFIX;
    }
    const rel = relative(projectRoot, getStateDir());
    if (rel.startsWith("..")) return DEFAULT_RECIPES_WATCH_PREFIX;
    const base = rel === "" ? STATE_DIR_DEFAULT : rel.split(sep).join("/");
    return `${base}/recipes/`;
  } catch {
    return DEFAULT_RECIPES_WATCH_PREFIX;
  }
}

/**
 * True if `relPath` (project-root-relative, POSIX-separated) may be something
 * the indexer cares about: has an extension that `include` can match AND no
 * path segment is in the exclude set (`node_modules`, `.git`, `dist`, etc.).
 *
 * Pure — same predicate the watcher applies to every chokidar event
 * before queueing a reindex. Recipe paths under
 * `<state-dir>/recipes/<id>.{sql,md}` (default `.codemap/recipes/`) are
 * also returned (caller uses `runCodemapIndex` which handles them
 * out-of-band).
 */
export function shouldIndexPath(
  relPath: string,
  excludeDirNames: ReadonlySet<string>,
  recipesPrefix: string = DEFAULT_RECIPES_WATCH_PREFIX,
  mayBeIncluded: (path: string) => boolean = matchesDefaultInclude,
): boolean {
  if (relPath === "" || relPath === ".") return false;
  if (hasExcludedSegment(relPath, excludeDirNames)) return false;
  // Check extension last (cheaper bail above).
  if (mayBeIncluded(relPath)) return true;
  const ext = extname(relPath);
  // Project-local recipes under `<state-dir>/recipes/`.
  if ((ext === ".sql" || ext === ".md") && relPath.startsWith(recipesPrefix)) {
    return true;
  }
  return false;
}

// Path-segment scan, hand-rolled (no .split('/')) so we don't allocate per
// call — watcher fires on every unrelated edit, this hot-loops.
function hasExcludedSegment(
  relPath: string,
  excludeDirNames: ReadonlySet<string>,
): boolean {
  let start = 0;
  for (let i = 0; i <= relPath.length; i++) {
    const ch = i < relPath.length ? relPath.charCodeAt(i) : 0;
    if (ch === 47 /* / */ || ch === 92 /* \\ */ || i === relPath.length) {
      if (i > start && excludeDirNames.has(relPath.slice(start, i))) {
        return true;
      }
      start = i + 1;
    }
  }
  return false;
}

const ALWAYS_IGNORED = new Set(["node_modules", ".git"]);

/** Files and folders no backend has to look into. */
export function createWatchIgnore(
  excludeDirNames: ReadonlySet<string>,
  recipesPrefix: string,
): (relPath: string) => boolean {
  const statePrefix = recipesPrefix.replace(/recipes\/$/, "");
  return (relPath) =>
    hasExcludedSegment(relPath, ALWAYS_IGNORED) ||
    hasExcludedSegment(relPath, excludeDirNames) ||
    (relPath.startsWith(statePrefix) &&
      !`${relPath}/`.startsWith(recipesPrefix));
}

/**
 * Coalesce add / change / unlink events into a single batch fired after
 * `delayMs` of quiet. Resets the timer on every `trigger()` so a burst
 * of edits (e.g. `git checkout`, `npm install`) collapses to one
 * reindex call instead of one per file.
 *
 * Pure — caller wires the actual flush handler. Test-driven: a fake
 * timer can drive `flushNow` deterministically.
 */
export interface Debouncer {
  /** Add a path to the pending set; resets the quiet timer. */
  trigger(path: string): void;
  /** Force-flush the pending set immediately (called on shutdown). */
  flushNow(): void;
  /** Clear the timer + pending set without flushing (test cleanup). */
  reset(): void;
  /** Current pending set size (for tests / status logs). */
  pendingSize(): number;
}

export function createDebouncer(
  onFlush: (paths: ReadonlySet<string>) => void,
  delayMs: number,
): Debouncer {
  let pending: Set<string> = new Set();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pending.size === 0) return;
    const batch = pending;
    pending = new Set();
    onFlush(batch);
  };

  return {
    trigger(path) {
      pending.add(path);
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(flush, delayMs);
    },
    flushNow: flush,
    reset() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      pending = new Set();
    },
    pendingSize() {
      return pending.size;
    },
  };
}

/** Default debounce — long enough to coalesce a single editor save burst, short enough that agents don't perceive lag. */
export const DEFAULT_DEBOUNCE_MS = 250;

/**
 * Module-level "watcher is keeping the index live" flag. Read by
 * `handleAudit` to skip its incremental-index prelude — turning the
 * audit's expensive boot-time prelude into a no-op in `mcp --watch`
 * / `serve --watch` deployments. See [`docs/architecture.md` § Watch wiring](../../docs/architecture.md#cli-usage).
 *
 * **Set true ONLY after** the optional `onPrime` callback resolves
 * (typically a `runCodemapIndex({mode: 'incremental'})` catch-up). A
 * watcher that just booted hasn't seen the historical drift between
 * `last_indexed_commit` and HEAD — handleAudit must NOT trust the
 * index until that catch-up runs. Caught by CodeRabbit on PR #47.
 *
 * **Set false when:** stop() is called (graceful shutdown), or the
 * backend emits an error (chokidar dying mid-flight). The "active"
 * status reflects "the watcher is healthy AND has caught up", not raw
 * "we tried to start a watcher".
 *
 * Single-flag design: the watcher is process-scoped — at most one live
 * watcher per server process, so a singleton matches the actual
 * topology.
 */
let watchActive = false;

/**
 * An update failed, so the index lacks changes that no later event reports.
 * Until the whole project was checked, readers have to look for themselves,
 * which also tells them why it doesn't work.
 */
let watchMissedChanges = false;

/** Debouncer + in-flight reindex state for index freshness metadata. */
let watchDebouncer: Debouncer | undefined;
let watchAwaitBatch: (() => Promise<void>) | undefined;
let watchHoldsChange: (() => boolean) | undefined;
let watchReindexInFlight = false;
let watchPrimeInFlight = false;
let firstLookSucceeded = false;
/** Batches chained on `inFlight` but not yet running or still running. */
let watchReindexPendingBatches = 0;

export function getWatchSyncState(): Readonly<{
  pending_paths: number;
  reindex_in_flight: boolean;
}> {
  return {
    pending_paths: watchDebouncer?.pendingSize() ?? 0,
    reindex_in_flight:
      watchReindexInFlight ||
      watchPrimeInFlight ||
      watchReindexPendingBatches > 0,
  };
}

/** Give queued watcher work a bounded head start over query execution. */
export async function drainWatchSync(timeoutMs = 1_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (watchAwaitBatch !== undefined) {
    const sync = getWatchSyncState();
    if (!sync.reindex_in_flight && sync.pending_paths === 0) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const expired = new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), remaining);
      });
      const completed = await Promise.race([
        watchAwaitBatch().then(() => true),
        expired,
      ]);
      if (!completed) return;
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** A file that is written all the time must not hold an answer back for longer. */
const SEEN_CHANGES_WAIT_MS = 1_000;
const SEEN_CHANGES_POLL_MS = 20;

/**
 * Wait until changes that the system has reported are queued. A backend holds
 * them back for a moment, until a file is written completely.
 */
export async function awaitSeenChanges(): Promise<void> {
  const deadline = performance.now() + SEEN_CHANGES_WAIT_MS;
  while (watchHoldsChange?.() === true && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, SEEN_CHANGES_POLL_MS));
  }
}

export function isWatchActive(): boolean {
  return watchActive && !watchMissedChanges;
}

/**
 * Whether the index has every change from before this call: the watcher is
 * active, or its first look started after the call arrived.
 */
export function isIndexFreshForCall(): boolean {
  return (
    isWatchActive() ||
    (isBeforeFirstIndexRun() && firstLookSucceeded && !watchMissedChanges)
  );
}

/** Test-only escape hatch — drops the flag so a test that booted a fake watcher leaves a clean slate for siblings. */
export function _resetWatchStateForTests(): void {
  watchActive = false;
  watchMissedChanges = false;
  watchDebouncer = undefined;
  watchAwaitBatch = undefined;
  watchHoldsChange = undefined;
  watchReindexInFlight = false;
  watchPrimeInFlight = false;
  firstLookSucceeded = false;
  watchReindexPendingBatches = 0;
}

/** Test-only escape hatch — flips the flag without booting a real watcher (for handleAudit prelude-skip tests). */
export function _markWatchActiveForTests(): void {
  watchActive = true;
}

/**
 * With automatic indexing off, a server keeps a usable index up to date but
 * never builds one: its readers refuse and name `codemap --full`.
 */
function serverMayNotBuild(coverage: "full" | "any"): boolean {
  return (
    isServerIndexing() &&
    !getCodemapConfig().autoIndex &&
    !hasUsableIndex(coverage)
  );
}

/**
 * Standard `onPrime` callback for embedders that want `handleAudit` to
 * skip its incremental-index prelude. Runs an incremental reindex
 * against the current HEAD before the watcher is marked active, so
 * the "watcher is keeping the index live" claim is true on first
 * tool call (not just for events that arrive after boot). See the
 * `watchActive` JSDoc above + CodeRabbit on PR #47.
 */
export function createPrimeIndex(opts: {
  quiet: boolean;
  label?: string;
}): (isSecondLook?: boolean) => Promise<void> {
  const prefix = opts.label ?? "codemap watch";
  return async (isSecondLook = false) => {
    if (serverMayNotBuild("full")) return;
    const t0 = performance.now();
    await (isSecondLook ? refreshStaleIndexHere() : refreshStaleIndex());
    if (!opts.quiet && !isSecondLook) {
      const ms = Math.round(performance.now() - t0);
      // eslint-disable-next-line no-console -- intentional prime-status log
      console.error(`${prefix}: prime catch-up indexed in ${ms}ms`);
    }
  };
}

const IGNORE_FILE_POLL_MS = 500;

/** For more files, check the whole project: a server does that in its child process. */
const WHOLE_PROJECT_FILES = 500;

/**
 * The indexed files at or below `paths`, and the new files among them that a
 * full index would take.
 */
function resolveChangedFiles(paths: ReadonlySet<string>): string[] {
  const root = getProjectRoot();
  const files = new Set<string>();
  const newFiles: string[] = [];
  const db = openDb();
  try {
    const hasIndex = hasIndexTables(db);
    for (const path of paths) {
      if (hasIndex) {
        for (const file of indexedFilesAt(db, path)) files.add(file);
      }
      if (!files.has(path) && isExistingFile(join(root, path))) {
        newFiles.push(path);
      }
    }
  } finally {
    closeDb(db);
  }
  if (newFiles.length > 0) {
    try {
      for (const file of keepIncludedFiles(getCodemapConfig(), newFiles)) {
        files.add(file);
      }
    } catch (err) {
      watchMissedChanges = true;
      const msg = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console -- intentional error log on stderr
      console.error(`codemap watch: new files are not indexed yet: ${msg}`);
    }
  }
  return [...files];
}

function isExistingFile(path: string): boolean {
  try {
    return !lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function indexedFilesAt(db: CodemapDatabase, path: string): string[] {
  const rows =
    path === ""
      ? db.query<{ path: string }>("SELECT path FROM files").all()
      : db
          .query<{ path: string }>(
            "SELECT path FROM files WHERE path = ? OR (path > ? AND path < ?)",
          )
          // "0" is the character after "/".
          .all(path, `${path}/`, `${path}0`);
  return rows.map((row) => row.path);
}

/**
 * Standard onChange callback every embedder uses (cmd-watch, serve
 * --watch, mcp --watch): open DB, run targeted reindex on the changed
 * paths or check the whole project, log a one-line status to stderr unless
 * `quiet`. Errors are caught + logged so a transient parse failure doesn't
 * kill the watch loop.
 */
export function createReindexOnChange(opts: {
  quiet: boolean;
  /** Optional label so serve/mcp embedders distinguish their stderr lines from a standalone watch session. */
  label?: string;
}): (paths: ReadonlySet<string>) => Promise<void> {
  const prefix = opts.label ?? "codemap watch";
  return async (paths) => {
    if (serverMayNotBuild("any")) return;
    const t0 = performance.now();
    try {
      let what = "checked the whole project";
      const checkAll =
        watchMissedChanges || paths.has("") || paths.size > WHOLE_PROJECT_FILES;
      if (checkAll && !serverMayNotBuild("full")) {
        await refreshStaleIndex();
        watchMissedChanges = false;
      } else {
        const files = resolveChangedFiles(paths);
        if (files.length === 0) return;
        what = `reindex ${files.length} file(s)`;
        // Only a server has to: its targeted run would turn into a full rebuild
        // and block every request.
        if (!(isServerIndexing() && (await rebuildOutdatedIndex()))) {
          const db = openDb();
          try {
            await runCodemapIndex(db, { mode: "files", files, quiet: true });
          } finally {
            closeDb(db);
          }
        }
      }
      if (!opts.quiet) {
        const ms = Math.round(performance.now() - t0);
        // eslint-disable-next-line no-console -- intentional batch-status log on stderr
        console.error(`${prefix}: ${what} in ${ms}ms`);
      }
    } catch (err) {
      watchMissedChanges = true;
      const msg = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console -- intentional error log on stderr
      console.error(`${prefix}: reindex failed — ${msg}`);
    }
  };
}

export interface WatchLoopOpts {
  /** Project root the indexer is configured for. */
  root: string;
  /** `getExcludeDirNames()` — passed in so the engine doesn't reach into runtime state. */
  excludeDirNames: ReadonlySet<string>;
  /** `include` of the config; the default patterns when omitted. */
  include?: readonly string[];
  /**
   * Coalesced reindex callback. Path set is project-relative POSIX. For a path
   * that is a folder, or is gone, anything at or below it may have changed;
   * `""` is the whole project.
   */
  onChange: (paths: ReadonlySet<string>) => void | Promise<void>;
  /**
   * Project-root-relative POSIX prefix for `<state-dir>/recipes/` file
   * events. Defaults to `.codemap/recipes/` when omitted.
   */
  recipesWatchPrefix?: string;
  /**
   * Optional priming callback — runs after `backend.start()` but BEFORE
   * `isWatchActive()` flips to `true`. Embedders that want
   * `handleAudit` to skip its incremental-index prelude MUST supply
   * this (typically `() => runCodemapIndex({mode: 'incremental'})`),
   * otherwise the watcher is "running but not yet caught up" — see the
   * `watchActive` JSDoc above. A backend that needs time to get ready gets a
   * second look. If undefined, the flag flips immediately
   * (suitable for tests that don't care about audit prelude behavior).
   */
  onPrime?: (isSecondLook?: boolean) => Promise<void>;
  /** Override the default debounce; use 0 for testing. */
  debounceMs?: number;
  /**
   * Optional injected backend so tests don't need a real chokidar.
   * Production leaves this undefined and we boot a real `FSWatcher`.
   */
  backend?: WatchBackend;
}

/** `tree`: anything at or below the path may have changed or be gone. */
export type WatchEventKind = "add" | "change" | "unlink" | "tree";

/**
 * Backend abstraction so tests can drive the engine without spinning up
 * real filesystem watches (which are flaky in CI containers and would
 * pull chokidar into every test boot).
 */
export interface WatchBackend {
  /** Start watching `root`; emit `path` (absolute) on every {@link WatchEventKind}. */
  start(opts: {
    root: string;
    onEvent: (kind: WatchEventKind, absPath: string) => void;
    onError: (err: Error) => void;
  }): void;
  /**
   * Resolves when every change from now on is emitted. A backend without it
   * is ready after `start`.
   */
  whenReady?(): Promise<void>;
  /**
   * Whether a change to such a path was seen, but not emitted yet. Leaves out
   * a file that is written all the time: waiting for it would never end.
   */
  holdsChange?(isRelevant: (absPath: string) => boolean): boolean;
  /** Async to mirror chokidar's `.close()`. */
  stop(): Promise<void>;
}

/**
 * Boot the watcher. Returns a handle the caller uses to stop the loop
 * (drains the debounce timer + closes the underlying watcher).
 *
 * `onChange` is invoked with project-relative POSIX paths; the absolute
 * → relative + slash-normalize translation happens here so handlers
 * never see backslashes on Windows.
 */
export function runWatchLoop(opts: WatchLoopOpts): {
  stop: () => Promise<void>;
  /**
   * Resolves when the first `onPrime` finishes (immediate when absent). The
   * watcher can become active later, see {@link WatchBackend.whenReady}.
   */
  ready: Promise<void>;
} {
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const recipesPrefix = opts.recipesWatchPrefix ?? DEFAULT_RECIPES_WATCH_PREFIX;
  const isIgnored = createWatchIgnore(opts.excludeDirNames, recipesPrefix);
  const mayBeIncluded = includeExtensionMatcher(
    opts.include ?? DEFAULT_INCLUDE_PATTERNS,
  );

  // `onPrime` checks the whole project.
  watchMissedChanges = false;
  firstLookSucceeded = false;

  // Track in-flight onChange so stop() can drain. Serialise rather than
  // overlap — concurrent reindexes against the same DB are pointless and
  // can clash on writes. CodeRabbit caught the original fire-and-forget
  // on PR #47 (a stop() that returned while an onChange was still
  // re-indexing left the DB in a half-state).
  let inFlight: Promise<void> = Promise.resolve();
  const debouncer = createDebouncer((paths) => {
    watchReindexPendingBatches++;
    inFlight = inFlight
      .then(async () => {
        watchReindexInFlight = true;
        try {
          await Promise.resolve(opts.onChange(paths));
        } finally {
          watchReindexInFlight = false;
          watchReindexPendingBatches--;
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line no-console -- intentional onChange-error log
        console.error(`codemap watch: onChange failed — ${msg}`);
      });
  }, debounceMs);
  watchDebouncer = debouncer;

  const createBackend =
    process.platform === "darwin" || process.platform === "win32"
      ? createNativeBackend
      : createChokidarBackend;
  const backend: WatchBackend = opts.backend ?? createBackend(isIgnored);

  const outerIgnoreFiles = findOuterIgnoreFiles(opts.root);
  const onIgnoreFileChange = (now: Stats, before: Stats): void => {
    if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) {
      debouncer.trigger("");
    }
  };
  for (const file of outerIgnoreFiles) {
    watchFile(file, { interval: IGNORE_FILE_POLL_MS }, onIgnoreFileChange);
  }
  const stopPolling = (): void => {
    for (const file of outerIgnoreFiles) unwatchFile(file, onIgnoreFileChange);
  };

  let failed = false;
  const fail = (err: Error): void => {
    // Backend dying mid-flight = we're no longer keeping the index
    // live. Clear the flag so handleAudit re-enables its prelude
    // until the embedder restarts the watcher (or process exits).
    // CodeRabbit caught this on PR #47.
    watchActive = false;
    stopPolling();
    if (failed) return;
    failed = true;
    // eslint-disable-next-line no-console -- intentional: watcher errors must surface
    console.error(
      `codemap watch: the file watcher failed: ${err.message}. Changes may no longer be picked up in the background, as with --no-watch. Restart codemap to watch again.`,
    );
  };
  let saidCheckAll = false;
  backend.start({
    root: opts.root,
    onEvent: (kind, absPath) => {
      const rel = toRelativePosix(opts.root, absPath);
      if (rel === "" && kind === "tree" && !saidCheckAll) {
        saidCheckAll = true;
        // eslint-disable-next-line no-console -- intentional: say why the whole project is checked
        console.error(
          "codemap watch: the system may not have reported every change, so codemap checks the whole project.",
        );
      }
      if (posix.basename(rel) === ".gitignore" && !isIgnored(rel)) {
        debouncer.trigger("");
        return;
      }
      const isRelevant =
        kind === "tree"
          ? !isIgnored(rel)
          : shouldIndexPath(
              rel,
              opts.excludeDirNames,
              recipesPrefix,
              mayBeIncluded,
            );
      if (isRelevant) debouncer.trigger(rel);
    },
    onError: fail,
  });

  // Priming: only flip the active flag AFTER the optional catch-up
  // resolves. Without this, a `mcp --watch audit` immediately after
  // boot would skip the incremental-index prelude and read whatever
  // was in `.codemap/index.db` from the prior run (potentially stale by N
  // commits). CodeRabbit raised the freshness race on PR #47.
  let stopped = false;
  let primingDone: Promise<void>;
  let secondLook: Promise<void> | undefined;
  const activate = (): void => {
    if (!stopped && !failed) watchActive = true;
  };
  const backendReady = backend.whenReady?.();
  if (opts.onPrime === undefined) {
    watchActive = !failed;
    primingDone = Promise.resolve();
  } else {
    primingDone = (async () => {
      watchPrimeInFlight = true;
      try {
        await opts.onPrime!();
        firstLookSucceeded = !stopped && !failed;
        if (backendReady === undefined) activate();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line no-console -- intentional: prime errors must surface
        console.error(
          `codemap watch: prime failed — ${msg} (handleAudit will continue running its prelude)`,
        );
        // Leave watchActive = false; embedder may decide to stop or
        // tolerate. We don't tear down here — the watcher is still
        // catching new edits, just can't promise historical freshness.
      } finally {
        watchPrimeInFlight = false;
      }
    })();
    // A change between the first look and `whenReady` was never emitted.
    const lookAgain = async (): Promise<void> => {
      try {
        await opts.onPrime!(true);
        activate();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line no-console -- intentional: prime errors must surface
        console.error(`codemap watch: prime failed — ${msg}`);
      }
    };
    void Promise.all([primingDone, backendReady]).then(() => {
      if (backendReady === undefined || stopped || failed) return;
      secondLook = lookAgain();
    });
  }

  watchHoldsChange = () =>
    backend.holdsChange?.((absPath) => {
      const rel = toRelativePosix(opts.root, absPath);
      if (isIgnored(rel)) return false;
      // Without an extension it may be a folder that was moved or deleted.
      return (
        extname(rel) === "" ||
        posix.basename(rel) === ".gitignore" ||
        mayBeIncluded(rel)
      );
    }) === true;

  watchAwaitBatch = async () => {
    debouncer.flushNow();
    await Promise.all([primingDone, inFlight]);
  };

  return {
    ready: primingDone,
    async stop() {
      // Stop early so handleAudit doesn't keep skipping prelude while
      // we're shutting down (any in-flight audit reads a "stale"
      // signal which is the correct conservative behavior).
      stopped = true;
      watchActive = false;
      stopPolling();
      // Wait for the priming pass to finish (if still running) so we
      // don't tear down its DB connection out from under it.
      await primingDone;
      await secondLook;
      // Force any pending debounced batch to fire one last time.
      debouncer.flushNow();
      // Drain in-flight onChange (the just-fired batch + any prior
      // ones still re-indexing).
      await inFlight;
      // chokidar closes its watchers one by one. A server that is about to
      // exit leaves that to the operating system.
      if (serverStopSignal()?.aborted !== true) await backend.stop();
      watchDebouncer = undefined;
      watchAwaitBatch = undefined;
      watchHoldsChange = undefined;
      watchReindexInFlight = false;
      watchPrimeInFlight = false;
      watchActive = false;
    },
  };
}

/**
 * Convert an absolute path emitted by chokidar to a project-relative
 * POSIX path matching `files.path` storage format. Mirrors
 * `toProjectRelative` in `validate-engine.ts` (Windows backslashes →
 * forward slashes) but works on absolute inputs.
 */
function toRelativePosix(root: string, absPath: string): string {
  const rel = relative(root, absPath);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

const CHOKIDAR_STABLE_MS = 200;
const CHOKIDAR_POLL_MS = 50;

/**
 * Backend for Linux and other systems: chokidar v5 with `awaitWriteFinish`
 * (chunked-write detection — handles editors that write large files in chunks)
 * and `atomic` (mv-replace editors don't trigger spurious unlink+add).
 */
function createChokidarBackend(
  isIgnored: (relPath: string) => boolean,
): WatchBackend {
  let watcher: FSWatcher | undefined;
  let ready: Promise<void> | undefined;
  const heldSince = new Map<string, number>();
  const busyPaths = createBusyPaths();
  return {
    start({ root, onEvent, onError }) {
      watcher = chokidar().watch(root, {
        ignoreInitial: true,
        atomic: true,
        // See chokidar docs § Persistence — `awaitWriteFinish: true`
        // polls file size until stable, defaulting to 2s. We use a
        // shorter window since codemap reindex is cheap on a single
        // file and we'd rather react quickly.
        awaitWriteFinish: {
          stabilityThreshold: CHOKIDAR_STABLE_MS,
          pollInterval: CHOKIDAR_POLL_MS,
        },
        ignored: (path) => isIgnored(toRelativePosix(root, path)),
      });
      const started = watcher;
      ready = new Promise((resolve) => started.once("ready", resolve));
      watcher.on("add", (p) => onEvent("add", p));
      watcher.on("change", (p) => onEvent("change", p));
      watcher.on("unlink", (p) => onEvent("unlink", p));
      watcher.on("error", (err) => onError(err as Error));
      watcher.on("raw", (_event, name, details) => {
        // With polling, `name` is the whole path and there is no `watchedPath`.
        const { watchedPath = name } = details as { watchedPath?: string };
        // A watched folder reports the name inside it, a file its own name.
        const isOwnName =
          !name || name === watchedPath || posix.basename(watchedPath) === name;
        const path = isOwnName ? watchedPath : join(watchedPath, name);
        busyPaths.sawChange(path);
        heldSince.set(path, performance.now());
      });
    },
    whenReady: () => ready ?? Promise.resolve(),
    holdsChange(isRelevant) {
      const emittedBefore =
        performance.now() - CHOKIDAR_STABLE_MS - 2 * CHOKIDAR_POLL_MS;
      for (const [path, since] of heldSince) {
        if (since < emittedBefore) heldSince.delete(path);
        else if (!busyPaths.isBusy(path) && isRelevant(path)) return true;
      }
      return false;
    },
    async stop() {
      if (watcher !== undefined) {
        await watcher.close();
        watcher = undefined;
      }
    },
  };
}
