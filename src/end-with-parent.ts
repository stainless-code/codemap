import { Worker } from "node:worker_threads";

/** External: the event "disconnect" doesn't reach a process whose main thread is busy. */
const WATCH_PARENT = `
const { workerData: parentPid } = require("node:worker_threads");
setInterval(() => {
  let gone = process.ppid !== parentPid;
  try { process.kill(parentPid, 0); } catch { gone = true; }
  if (gone) process.kill(process.pid, "SIGKILL");
}, 500);`;

export function endWithParent(parentPid: number): void {
  new Worker(WATCH_PARENT, { eval: true, workerData: parentPid }).unref();
}
