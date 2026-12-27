import { Worker } from "node:worker_threads";

import { searchFiles } from "./application/text-search";
import type {
  SearchChildInput,
  SearchChildReply,
} from "./application/text-search-process";
import { endWithParent } from "./end-with-parent";

const TICK_MS = 100;
const TICKS_PER_FILE = 10;
const MAX_PATH_BYTES = 16_384;

const STOP_AT_SLOW_FILE = `
const { writeSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
const [turn, length] = [0, 1];
const state = new Int32Array(workerData, 0, 2);
let ticks = 0;
let seen = 0;
setInterval(() => {
  const now = Atomics.load(state, turn);
  const bytes = Atomics.load(state, length);
  ticks = bytes > 0 && now === seen ? ticks + 1 : 0;
  seen = now;
  if (ticks < ${TICKS_PER_FILE}) return;
  writeSync(1, Buffer.from(new Uint8Array(workerData, 8, bytes)));
  process.kill(process.pid, "SIGKILL");
}, ${TICK_MS});`;

/** External: a regular expression keeps the main thread busy, so another one watches it. */
function stopAtSlowFile(): (path: string | undefined) => void {
  const shared = new SharedArrayBuffer(8 + MAX_PATH_BYTES);
  const state = new Int32Array(shared, 0, 2);
  const target = new Uint8Array(shared, 8);
  new Worker(STOP_AT_SLOW_FILE, { eval: true, workerData: shared }).unref();
  return (path) => {
    const bytes = Buffer.from(path ?? "").subarray(0, MAX_PATH_BYTES);
    target.set(bytes);
    Atomics.add(state, 0, 1);
    Atomics.store(state, 1, bytes.length);
  };
}

endWithParent(Number(process.argv[2]));

process.once("message", (input: SearchChildInput) => {
  const { config, request, tooSlow, maxLines } = input;
  let reply: SearchChildReply;
  try {
    const onMatching = request.regex ? stopAtSlowFile() : undefined;
    reply = {
      ok: true,
      result: searchFiles(config, request, { tooSlow, onMatching, maxLines }),
    };
  } catch (error) {
    reply = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  process.send!(reply);
});
