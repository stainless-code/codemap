import { lstatSync, mkdirSync, readdirSync, rmdirSync, watch } from "node:fs";
import {
  basename,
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
import {
  getCodemapConfig,
  getProjectRoot,
  getStateDir,
  isPathExcluded,
} from "../runtime";
import { findOuterIgnoreFiles, includeMatcher } from "./git-tree";
import { importFolderStates } from "./import-folders";
import { hasIndexTables } from "./index-coverage";
import { keepIncludedFiles } from "./index-engine";
import {
  ancestorManifestPaths,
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
import { createSettlingPaths } from "./settling-paths";
import { STATE_DIR_DEFAULT } from "./state-dir";
import { followTrackedExceptions } from "./tracked-exceptions";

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
  isException: (path: string) => boolean = () => false,
): boolean {
  if (relPath === "" || relPath === ".") return false;
  if (isPathExcluded(relPath, excludeDirNames) && !isException(relPath)) {
    return false;
  }
  if (mayBeIncluded(relPath)) return true;
  const ext = extname(relPath);
  if ((ext === ".sql" || ext === ".md") && relPath.startsWith(recipesPrefix)) {
    return true;
  }
  return false;
}

const ALWAYS_IGNORED = new Set(["node_modules", ".git"]);

export function createWatchIgnore(
  excludeDirNames: ReadonlySet<string>,
  recipesPrefix: string,
  isException: (path: string) => boolean = () => false,
): (relPath: string) => boolean {
  const statePrefix = recipesPrefix.replace(/recipes\/$/, "");
  return (relPath) =>
    isPathExcluded(relPath, ALWAYS_IGNORED) ||
    (isPathExcluded(relPath, excludeDirNames) && !isException(relPath)) ||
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
const IMPORT_FOLDERS = "./";

let watchActive = false;

let watchMissedChanges = false;

let watchDebouncer: Debouncer | undefined;
let watchAwaitBatch: (() => Promise<void>) | undefined;
let watchCatchUp: (() => Promise<boolean>) | undefined;
let watchBatches = 0;
let watchOuterFiles: OuterFiles | undefined;
let watchImportInputs:
  | ((db: CodemapDatabase, readAt: number) => void)
  | undefined;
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

export async function drainWatchSync(timeoutMs = 1_000): Promise<boolean> {
  if (watchAwaitBatch === undefined) return true;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timeout = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([watchAwaitBatch().then(() => true), expired]);
  } finally {
    clearTimeout(timeout);
  }
}

export async function catchUpWithDisk(): Promise<boolean> {
  watchOuterFiles?.look();
  return (await watchCatchUp?.()) === true;
}

export function getWatchBatchCount(): number {
  return watchBatches;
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
  watchCatchUp = undefined;
  watchOuterFiles?.stop();
  watchOuterFiles = undefined;
  watchImportInputs = undefined;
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
    fileOrFolder === IMPORT_FOLDERS ||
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
    watchImportInputs?.(db, readAt);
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
        what =
          files.length === 0
            ? "checked where imports lead"
            : `reindex ${files.length} file(s)`;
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
  excludeTrackedDirNames?: ReadonlySet<string>;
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
    onSeen: (absPath: string) => void;
    onEvent: (kind: WatchEventKind, absPath: string) => void;
    onError: (err: Error) => void;
  }): void;
  whenReady?(): Promise<void>;
  watchToo?(absPaths: readonly string[]): void;
  seesMarkers?(): boolean;
  flush?(): void;
  stop(): Promise<void>;
}

export function runWatchLoop(opts: WatchLoopOpts): {
  stop: () => Promise<void>;
  ready: Promise<void>;
} {
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const recipesPrefix = opts.recipesWatchPrefix ?? DEFAULT_RECIPES_WATCH_PREFIX;
  const exceptions = followTrackedExceptions({
    root: opts.root,
    excludeDirNames: opts.excludeDirNames,
    excludeTrackedDirNames: opts.excludeTrackedDirNames ?? opts.excludeDirNames,
  });
  const isIgnored = createWatchIgnore(
    opts.excludeDirNames,
    recipesPrefix,
    exceptions.hasFileOrFolder,
  );
  const mayBeIncluded = includeMatcherForAnyFolder(
    opts.include ?? DEFAULT_INCLUDE_PATTERNS,
  );

  watchMissedChanges = false;
  firstLookSucceeded = false;

  let inFlight: Promise<void> = Promise.resolve();
  const debouncer = createDebouncer((paths) => {
    watchBatches++;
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

  const { indexFile } = exceptions;
  let importFolders: ReadonlyMap<string, string> = new Map();
  const outerFiles = createOuterFiles(
    [
      ...findOuterIgnoreFiles(opts.root),
      ...ancestorManifestPaths(opts.root),
      ...(indexFile === undefined ? [] : [indexFile]),
    ],
    (changed) => {
      const { hasChanged, added } = exceptions.readAgain();
      backend.watchToo?.(added.map((path) => join(opts.root, path)));
      const others = changed.filter((path) => !importFolders.has(path));
      if (hasChanged || others.some((path) => path !== indexFile)) {
        debouncer.trigger("");
      }
      if (others.length < changed.length) debouncer.trigger(IMPORT_FOLDERS);
    },
  );
  exceptions.readAgain();
  watchOuterFiles = outerFiles;
  watchImportInputs = (db, readAt) => {
    tsconfigFiles = readTsconfigFiles(db);
    importFolders = importFolderStates(db, opts.root);
    outerFiles.follow(
      tsconfigFiles
        .filter((file) => isAbsolute(file) || isIgnored(file))
        .map((file) => resolve(opts.root, file)),
      readAt,
      importFolders,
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
  const stateFolder = posix.dirname(recipesPrefix);
  let saidCheckAll = false;
  const checkWholeProject = (): void => {
    if (!saidCheckAll) {
      saidCheckAll = true;
      // eslint-disable-next-line no-console -- intentional: say why the whole project is checked
      console.error(
        "codemap watch: the system may not have reported every change, so codemap checks the whole project.",
      );
    }
    debouncer.trigger("");
  };
  const markers = createMarkers(
    join(opts.root, stateFolder),
    checkWholeProject,
  );
  backend.start({
    root: opts.root,
    onSeen: markers.onSeen,
    onEvent: (kind, absPath) => {
      const rel = toRelativePosix(opts.root, absPath);
      if (rel === "" && kind === "tree") {
        checkWholeProject();
        return;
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
              exceptions.hasFileOrFolder,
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
        console.error(`codemap watch: prime failed — ${msg}`);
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

  watchCatchUp = async () => {
    const canSeeMarkers = !isIgnored(stateFolder) && backend.seesMarkers?.();
    if (!canSeeMarkers || !(await markers.isReported())) return false;
    backend.flush?.();
    return true;
  };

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
      watchCatchUp = undefined;
      watchOuterFiles = undefined;
      watchImportInputs = undefined;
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

const MARKER_WAIT_MS = 250;
const DISTRUST_MS = 10 * 60_000;
const LATE_MARKERS_BEFORE_PAUSE = 3;
const PAUSE_MS = 60_000;

/**
 * External: the systems report changes in the order in which they were made.
 * Once the watcher reports a folder that was made just now, it has reported
 * every earlier change. Git doesn't list empty folders. An overloaded macOS
 * leaves out changes, in our test also about half of these folders. One whose
 * `fseventsd` is stuck reports them seconds late.
 */
function createMarkers(folder: string, checkWholeProject: () => void) {
  const prefix = `seen-${process.pid}-`;
  const arrivals = new Map<string, () => void>();
  let made = 0;
  let lastSeen = 0;
  let lostOneAt: number | undefined;
  let lateInARow = 0;
  let lastLateAt = 0;

  const isLate = () => lateInARow >= LATE_MARKERS_BEFORE_PAUSE;

  const noteArrival = (inTime: boolean): boolean => {
    if (inTime) {
      if (isLate()) checkWholeProject();
      lateInARow = 0;
    } else {
      lateInARow++;
      lastLateAt = performance.now();
    }
    return inTime;
  };

  const mayMissChanges = (): boolean => {
    if (lostOneAt === undefined) return false;
    if (performance.now() - lostOneAt < DISTRUST_MS) return true;
    lostOneAt = undefined;
    checkWholeProject();
    return false;
  };

  return {
    onSeen(absPath: string): void {
      const name = basename(absPath);
      if (!name.startsWith(prefix)) return;
      const number = Number(name.slice(prefix.length));
      if (number > lastSeen + 1) lostOneAt = performance.now();
      lastSeen = Math.max(lastSeen, number);
      arrivals.get(name)?.();
    },
    async isReported(): Promise<boolean> {
      if (isLate() && performance.now() - lastLateAt < PAUSE_MS) return false;
      const name = `${prefix}${made + 1}`;
      const path = join(folder, name);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arrival = new Promise<boolean>((resolve) => {
        // External: on Linux, Bun hands over a batch of events folder by folder:
        // https://github.com/oven-sh/bun/blob/bun-v1.4.4/src/runtime/node/path_watcher.rs#L1005
        arrivals.set(name, () => setImmediate(resolve, true));
        timer = setTimeout(() => resolve(false), MARKER_WAIT_MS);
      });
      try {
        mkdirSync(path);
        made++;
        rmdirSync(path);
        return (
          !mayMissChanges() && noteArrival(await arrival) && !mayMissChanges()
        );
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        arrivals.delete(name);
      }
    },
  };
}

/**
 * External: chokidar reads a new folder first and watches it some steps later,
 * so it never reports what changes in between:
 * https://github.com/paulmillr/chokidar/blob/5.0.0/src/handler.ts#L655
 */
function createNewFolders(
  isIgnored: (absPath: string) => boolean,
  see: (event: string, absPath: string) => void,
) {
  const watchers = new Map<string, ReturnType<typeof watch>>();

  const forget = (folder: string) => {
    for (const [path, watcher] of watchers) {
      if (!isInFolder(folder, path)) continue;
      watcher.close();
      watchers.delete(path);
    }
  };

  const watchTree = (path: string) => {
    if (isIgnored(path)) return;
    try {
      if (!lstatSync(path).isDirectory()) return;
      const watcher = watch(path, (event, name) =>
        see(event, name === null ? path : join(path, name)),
      );
      watcher.on("error", () => forget(path));
      watchers.set(path, watcher);
      for (const name of readdirSync(path)) watchTree(join(path, name));
    } catch {
      return;
    }
  };

  return {
    follow(path: string) {
      forget(path);
      watchTree(path);
    },
    stop: () => watchers.forEach((watcher) => watcher.close()),
  };
}

function createChokidarBackend(
  isIgnored: (relPath: string) => boolean,
): WatchBackend {
  let watcher: FSWatcher | undefined;
  let ready: Promise<void> | undefined;
  let settling: ReturnType<typeof createSettlingPaths> | undefined;
  let newFolders: ReturnType<typeof createNewFolders>;
  return {
    start({ root, onSeen, onEvent, onError }) {
      const isIgnoredPath = (path: string) =>
        isIgnored(toRelativePosix(root, path));
      const { observe } = (settling = createSettlingPaths(
        isIgnoredPath,
        onEvent,
      ));
      const started = chokidar().watch(root, {
        ignoreInitial: true,
        atomic: false,
        ignored: isIgnoredPath,
      });
      watcher = started;
      ready = new Promise((resolve) => started.once("ready", resolve));
      const see = (event: string, path: string) => {
        onSeen(path);
        if (isIgnoredPath(path)) return;
        if (event === "rename") newFolders.follow(path);
        observe(path, event === "rename");
      };
      newFolders = createNewFolders(isIgnoredPath, see);
      started.on("add", (path) => observe(path, true));
      started.on("change", (path) => observe(path, false));
      started.on("unlink", (path) => observe(path, true));
      started.on("error", (err) => onError(err as Error));
      started.on("raw", (event, name, details) => {
        // External: with polling, `name` is the whole path and there is no `watchedPath`.
        const { watchedPath = name } = details as { watchedPath?: string };
        // External: a watched folder reports the name inside it, a file its own name.
        const isOwnName =
          !name || name === watchedPath || posix.basename(watchedPath) === name;
        see(event, isOwnName ? watchedPath : join(watchedPath, name));
      });
    },
    whenReady: () => ready ?? Promise.resolve(),
    watchToo: (paths) => watcher?.add([...paths]),
    seesMarkers: () => watcher?.options.usePolling === false,
    flush: () => settling?.flush(),
    async stop() {
      settling?.stop();
      newFolders.stop();
      await watcher?.close();
      watcher = undefined;
    },
  };
}
