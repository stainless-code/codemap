import { lstatSync } from "node:fs";
import {
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";

import type { FSWatcher } from "chokidar";

import { DEFAULT_INCLUDE_PATTERNS } from "../config";
import { closeDb, openDb } from "../db";
import type { CodemapDatabase } from "../db";
import { chokidar } from "../lazy-packages";
import { isInFolder } from "../own-packages";
import { getCodemapConfig, getProjectRoot, getStateDir } from "../runtime";
import { createBusyPaths } from "./busy-paths";
import { findOuterIgnoreFiles, includeMatcher } from "./git-tree";
import { hasIndexTables } from "./index-coverage";
import { keepIncludedFiles } from "./index-engine";
import {
  ancestorManifestPaths,
  outerInstallFolders,
  readTsconfigFiles,
  RESOLVER_FILE_NAMES,
} from "./index-fingerprint";
import { hasUsableIndex } from "./index-guard";
import { createNativeBackend } from "./native-watch-backend";
import { createOuterFiles } from "./outer-files";
import type { OuterFiles } from "./outer-files";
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

function includeMatcherForAnyFolder(
  include: readonly string[],
): (path: string) => boolean {
  const names = include
    .filter((pattern) => !pattern.startsWith("!"))
    .map((pattern) => `**/${posix.basename(pattern)}`);
  return includeMatcher(names) ?? (() => true);
}

const matchesDefaultInclude = includeMatcherForAnyFolder(
  DEFAULT_INCLUDE_PATTERNS,
);

export const DEFAULT_RECIPES_WATCH_PREFIX = `${STATE_DIR_DEFAULT}/recipes/`;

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

export function shouldIndexPath(
  relPath: string,
  excludeDirNames: ReadonlySet<string>,
  recipesPrefix: string = DEFAULT_RECIPES_WATCH_PREFIX,
  mayBeIncluded: (path: string) => boolean = matchesDefaultInclude,
): boolean {
  if (relPath === "" || relPath === ".") return false;
  if (hasExcludedSegment(relPath, excludeDirNames)) return false;
  if (mayBeIncluded(relPath)) return true;
  const ext = extname(relPath);
  if ((ext === ".sql" || ext === ".md") && relPath.startsWith(recipesPrefix)) {
    return true;
  }
  return false;
}

// Path-segment scan, hand-rolled (no .split('/')) so we don't allocate per call.
function hasExcludedSegment(
  relPath: string,
  excludeDirNames: ReadonlySet<string>,
): boolean {
  let start = 0;
  for (let i = 0; i <= relPath.length; i++) {
    const ch = i < relPath.length ? relPath.charCodeAt(i) : 0;
    if (ch === 47 || ch === 92 || i === relPath.length) {
      if (i > start && excludeDirNames.has(relPath.slice(start, i))) {
        return true;
      }
      start = i + 1;
    }
  }
  return false;
}

const ALWAYS_IGNORED = new Set(["node_modules", ".git"]);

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

export interface Debouncer {
  trigger(path: string): void;
  flushNow(): void;
  reset(): void;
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

export const DEFAULT_DEBOUNCE_MS = 250;

let watchActive = false;

let watchMissedChanges = false;

let watchDebouncer: Debouncer | undefined;
let watchAwaitBatch: (() => Promise<void>) | undefined;
let watchHoldsChange: (() => boolean) | undefined;
let watchOuterFiles: OuterFiles | undefined;
let watchTsconfigFiles: ((files: string[], readAt: number) => void) | undefined;
let tsconfigFiles: readonly string[] = [];
let watchReindexInFlight = false;
let watchPrimeInFlight = false;
let firstLookSucceeded = false;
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

const SEEN_CHANGES_WAIT_MS = 1_000;
const SEEN_CHANGES_POLL_MS = 20;

export async function awaitSeenChanges(): Promise<void> {
  watchOuterFiles?.look();
  const deadline = performance.now() + SEEN_CHANGES_WAIT_MS;
  while (watchHoldsChange?.() === true && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, SEEN_CHANGES_POLL_MS));
  }
}

export function isWatchActive(): boolean {
  return watchActive && !watchMissedChanges;
}

export function isIndexFreshForCall(): boolean {
  return (
    isWatchActive() ||
    (isBeforeFirstIndexRun() && firstLookSucceeded && !watchMissedChanges)
  );
}

export function _resetWatchStateForTests(): void {
  watchActive = false;
  watchMissedChanges = false;
  watchDebouncer = undefined;
  watchAwaitBatch = undefined;
  watchHoldsChange = undefined;
  watchOuterFiles?.stop();
  watchOuterFiles = undefined;
  watchTsconfigFiles = undefined;
  tsconfigFiles = [];
  watchReindexInFlight = false;
  watchPrimeInFlight = false;
  firstLookSucceeded = false;
  watchReindexPendingBatches = 0;
}

export function _markWatchActiveForTests(): void {
  watchActive = true;
}

function serverMayNotBuild(coverage: "full" | "any"): boolean {
  return (
    isServerIndexing() &&
    !getCodemapConfig().autoIndex &&
    !hasUsableIndex(coverage)
  );
}

function decidesWhereImportsLead(fileOrFolder: string): boolean {
  return (
    RESOLVER_FILE_NAMES.has(posix.basename(fileOrFolder)) ||
    tsconfigFiles.some((tsconfig) => isInFolder(fileOrFolder, tsconfig))
  );
}

async function updateAndFollow(
  updateIndex: () => Promise<unknown>,
): Promise<void> {
  const readAt = Date.now();
  await updateIndex();
  const db = openDb();
  try {
    watchTsconfigFiles?.(readTsconfigFiles(db), readAt);
  } finally {
    closeDb(db);
  }
}

export function createPrimeIndex(opts: {
  quiet: boolean;
  label?: string;
}): (isSecondLook?: boolean) => Promise<void> {
  const prefix = opts.label ?? "codemap watch";
  return async (isSecondLook = false) => {
    if (serverMayNotBuild("full")) return;
    const t0 = performance.now();
    await updateAndFollow(
      isSecondLook ? refreshStaleIndexHere : refreshStaleIndex,
    );
    if (!opts.quiet && !isSecondLook) {
      const ms = Math.round(performance.now() - t0);
      // eslint-disable-next-line no-console -- intentional prime-status log
      console.error(`${prefix}: prime catch-up indexed in ${ms}ms`);
    }
  };
}

const WHOLE_PROJECT_FILES = 500;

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

async function reindexFiles(files: string[]): Promise<void> {
  // Only a server has to: its targeted run would turn into a full rebuild
  // and block every request.
  if (isServerIndexing() && (await rebuildOutdatedIndex())) return;
  const db = openDb();
  try {
    await runCodemapIndex(db, { mode: "files", files, quiet: true });
  } finally {
    closeDb(db);
  }
}

export function createReindexOnChange(opts: {
  quiet: boolean;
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
        await updateAndFollow(refreshStaleIndex);
        watchMissedChanges = false;
      } else {
        const files = resolveChangedFiles(paths);
        if (files.length === 0 && ![...paths].some(decidesWhereImportsLead)) {
          return;
        }
        what = `reindex ${files.length} file(s)`;
        await updateAndFollow(() => reindexFiles(files));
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
  root: string;
  excludeDirNames: ReadonlySet<string>;
  include?: readonly string[];
  onChange: (paths: ReadonlySet<string>) => void | Promise<void>;
  recipesWatchPrefix?: string;
  onPrime?: (isSecondLook?: boolean) => Promise<void>;
  debounceMs?: number;
  backend?: WatchBackend;
}

export type WatchEventKind = "add" | "change" | "unlink" | "tree";

export interface WatchBackend {
  start(opts: {
    root: string;
    onEvent: (kind: WatchEventKind, absPath: string) => void;
    onError: (err: Error) => void;
  }): void;
  whenReady?(): Promise<void>;
  holdsChange?(isRelevant: (absPath: string) => boolean): boolean;
  stop(): Promise<void>;
}

export function runWatchLoop(opts: WatchLoopOpts): {
  stop: () => Promise<void>;
  ready: Promise<void>;
} {
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const recipesPrefix = opts.recipesWatchPrefix ?? DEFAULT_RECIPES_WATCH_PREFIX;
  const isIgnored = createWatchIgnore(opts.excludeDirNames, recipesPrefix);
  const mayBeIncluded = includeMatcherForAnyFolder(
    opts.include ?? DEFAULT_INCLUDE_PATTERNS,
  );

  watchMissedChanges = false;
  firstLookSucceeded = false;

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

  // External: on macOS chokidar keeps one file open per watched file, and a
  // process with more than 10,240 open files can't start `git`.
  const createBackend =
    process.platform === "darwin" || process.platform === "win32"
      ? createNativeBackend
      : createChokidarBackend;
  const backend: WatchBackend = opts.backend ?? createBackend(isIgnored);

  const outerFiles = createOuterFiles(
    [
      ...findOuterIgnoreFiles(opts.root),
      ...ancestorManifestPaths(opts.root),
      ...outerInstallFolders(opts.root),
    ],
    () => debouncer.trigger(""),
  );
  watchOuterFiles = outerFiles;
  watchTsconfigFiles = (files, readAt) => {
    tsconfigFiles = files;
    outerFiles.follow(
      files
        .filter((file) => isAbsolute(file) || isIgnored(file))
        .map((file) => resolve(opts.root, file)),
      readAt,
    );
  };

  let failed = false;
  const fail = (err: Error): void => {
    watchActive = false;
    outerFiles.stop();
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
            ) ||
            (decidesWhereImportsLead(rel) && !isIgnored(rel));
      if (isRelevant) debouncer.trigger(rel);
    },
    onError: fail,
  });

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
      } finally {
        watchPrimeInFlight = false;
      }
    })();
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
        decidesWhereImportsLead(rel) ||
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
      stopped = true;
      watchActive = false;
      outerFiles.stop();
      await primingDone;
      await secondLook;
      debouncer.flushNow();
      await inFlight;
      // External: chokidar closes its watchers one by one. A server that is
      // about to exit leaves that to the operating system.
      if (serverStopSignal()?.aborted !== true) await backend.stop();
      watchDebouncer = undefined;
      watchAwaitBatch = undefined;
      watchHoldsChange = undefined;
      watchOuterFiles = undefined;
      watchTsconfigFiles = undefined;
      watchReindexInFlight = false;
      watchPrimeInFlight = false;
      watchActive = false;
    },
  };
}

function toRelativePosix(root: string, absPath: string): string {
  const rel = relative(root, absPath);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

const CHOKIDAR_STABLE_MS = 200;
const CHOKIDAR_POLL_MS = 50;

/**
 * External: chokidar `awaitWriteFinish` handles editors that write large
 * files in chunks, and `atomic` keeps mv-replace editors from firing
 * unlink+add.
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
        // External: with polling, `name` is the whole path and there is no `watchedPath`.
        const { watchedPath = name } = details as { watchedPath?: string };
        // External: a watched folder reports the name inside it, a file its own name.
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
