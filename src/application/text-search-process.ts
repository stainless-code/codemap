import { fork } from "node:child_process";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { CODEMAP_BUILD_OUTPUT_DIR } from "../build-output";
import type { ResolvedCodemapConfig } from "../config";
import type { SearchRequest, SearchResult } from "./text-search";

export interface SearchChildInput {
  config: ResolvedCodemapConfig;
  request: SearchRequest;
  tooSlow: string[];
}

export type SearchChildReply =
  | { ok: true; result: SearchResult }
  | { ok: false; error: string };

const fromDist =
  basename(dirname(fileURLToPath(import.meta.url))) ===
  CODEMAP_BUILD_OUTPUT_DIR;
const CHILD_PATH = fileURLToPath(
  new URL(
    fromDist ? "./text-search-child.mjs" : "../text-search-child.ts",
    import.meta.url,
  ),
);

const MAX_SLOW_FILES = 3;

/**
 * External: nothing in JavaScript stops a regular expression that never ends,
 * in Bun not even `Worker.terminate()`. So it runs in a process that can be
 * killed; what a fixed text costs is known.
 */
export async function searchText(
  config: ResolvedCodemapConfig,
  request: SearchRequest,
): Promise<SearchResult> {
  if (!request.regex) {
    const { searchFiles } = await import("./text-search");
    return searchFiles(config, request);
  }
  const tooSlow: string[] = [];
  for (;;) {
    const answer = await searchInChild({ config, request, tooSlow });
    if ("result" in answer) return answer.result;
    tooSlow.push(answer.slowFile);
    if (tooSlow.length === MAX_SLOW_FILES) {
      throw new Error(
        `Stopped: the regular expression takes more than a second for one file, in ${tooSlow.join(", ")}. A repetition inside a repetition, such as (a+)+, can take forever.`,
      );
    }
  }
}

function searchInChild(
  input: SearchChildInput,
): Promise<{ result: SearchResult } | { slowFile: string }> {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD_PATH, [String(process.pid)], {
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "pipe", "inherit", "ipc"],
      // External: Without it, Windows opens a console for the child.
      windowsHide: true,
    });
    let slowFile = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      slowFile += chunk;
    });
    child.once("message", (message) => {
      const reply = message as SearchChildReply;
      if (reply.ok) resolve({ result: reply.result });
      else reject(new Error(reply.error));
      child.kill("SIGKILL");
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (slowFile) resolve({ slowFile });
      const reason = signal ?? `exit code ${code}`;
      reject(new Error(`The search stopped early (${reason}).`));
    });
    child.send(input);
  });
}
