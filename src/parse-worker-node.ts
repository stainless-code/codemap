import { parentPort } from "node:worker_threads";

import { CSS_PROCESS_READY } from "./css-process";
import { lightningcss } from "./lazy-packages";
import { packLargestTables } from "./packed-rows";
import { parseWorkerInput } from "./parse-worker-core";
import type { WorkerInput } from "./parse-worker-core";

if (parentPort) {
  parentPort.on("message", (data: WorkerInput) => {
    const output = parseWorkerInput(data);
    packLargestTables(output.results);
    parentPort!.postMessage(output);
  });
} else if (process.send) {
  process.on("disconnect", () => process.exit());
  process.on("message", async (input: WorkerInput) => {
    for (const file of input.files) {
      const [parsed] = parseWorkerInput({ ...input, files: [file] }).results;
      await new Promise((sent) => process.send!(parsed, sent));
      // Lets "disconnect" through, so that this process ends with its parent.
      await new Promise(setImmediate);
    }
  });
  // Before it is ready, so that a missing package doesn't look like a
  // stylesheet that crashes the parser.
  lightningcss();
  process.send(CSS_PROCESS_READY);
} else {
  throw new Error("parse-worker-node must run in a worker or child process");
}
