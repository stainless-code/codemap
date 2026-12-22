import { parentPort } from "node:worker_threads";

import { parseWorkerInput } from "./parse-worker-core";
import type { WorkerInput } from "./parse-worker-core";

if (parentPort) {
  parentPort.on("message", (data: WorkerInput) => {
    parentPort!.postMessage(parseWorkerInput(data));
  });
} else if (process.send) {
  process.on("message", (data: WorkerInput) => {
    process.send!(parseWorkerInput(data));
  });
} else {
  throw new Error("parse-worker-node must run in a worker or child process");
}
