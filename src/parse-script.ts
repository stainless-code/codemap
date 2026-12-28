import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

import type { ParseResult, ParserOptions, Severity } from "oxc-parser";

import {
  computeParseTimeoutMs,
  ParseTimeoutError,
} from "./application/parse-timeout";
import { oxcParser } from "./lazy-packages";
import { LIMITED_PROCESS } from "./limited-process";

const LONGEST_SAFE_PATH = 10_000;
const BRACKET_LENGTH = 5;
const TRIAL_STARTED = "started";
const MORE_CALLS_THAN_A_REAL_PARSE = 500;

const BRACKET_OR_SEPARATOR = /[()[\]{}<,;]/g;

const TRIAL_THREAD = `
const { writeSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
const [parser, ...input] = workerData;
const { parseSync } = require(parser);
const parseBelow = (calls) => {
  const result = calls > 0 ? parseBelow(calls - 1) : parseSync(...input);
  return result;
};
writeSync(1, "${TRIAL_STARTED}");
parseBelow(${MORE_CALLS_THAN_A_REAL_PARSE});`;

const TRIAL = `
const { readFileSync } = require("node:fs");
const { Worker } = require("node:worker_threads");
const workerData = JSON.parse(readFileSync(0, "utf8"));
new Worker(${JSON.stringify(TRIAL_THREAD)}, { eval: true, workerData });`;

/**
 * External: oxc-parser ends the whole process when it runs out of stack on
 * deeply nested code, and no `catch` sees it. Such code counts as a syntax error.
 */
export function parseScript(
  file: string,
  text: string,
  options: ParserOptions = {},
): ParseResult {
  const { parseSync } = oxcParser();
  const message = mayBeTooDeep(text)
    ? whyTrialFails(file, text, options)
    : undefined;
  if (message === undefined) return parseSync(file, text, options);
  const { program, module, comments } = parseSync(file, "", options);
  const error = {
    severity: "Error" as Severity,
    message,
    labels: [],
    helpMessage: null,
    codeframe: null,
  };
  return { program, module, comments, errors: [error] };
}

function whyTrialFails(
  ...input: [string, string, ParserOptions]
): string | undefined {
  const { execPath = process.execPath, execArgv = [] } = LIMITED_PROCESS;
  const parser = createRequire(import.meta.url).resolve("oxc-parser");
  const timeout = computeParseTimeoutMs(input[1].length);
  const { status, stdout, error } = spawnSync(
    execPath,
    [...execArgv, "-e", TRIAL],
    {
      input: JSON.stringify([parser, ...input]),
      encoding: "utf8",
      timeout,
      windowsHide: true,
    },
  );
  if (status === 0) return undefined;
  if (String(stdout).endsWith(TRIAL_STARTED)) {
    return "nested too deeply to parse";
  }
  return (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
    ? new ParseTimeoutError(timeout).message
    : undefined;
}

export function mayBeTooDeep(text: string): boolean {
  if (text.length * BRACKET_LENGTH <= LONGEST_SAFE_PATH) return false;
  const openBrackets: number[] = [];
  let path = 0;
  let end = 0;
  BRACKET_OR_SEPARATOR.lastIndex = 0;
  while (BRACKET_OR_SEPARATOR.test(text)) {
    const at = BRACKET_OR_SEPARATOR.lastIndex - 1;
    path += at - end;
    end = at + 1;
    switch (text[at]) {
      case "(":
      case "[":
      case "{": {
        path += BRACKET_LENGTH;
        openBrackets.push(path);
        break;
      }
      case "<": {
        path += BRACKET_LENGTH;
        break;
      }
      case ",":
      case ";": {
        if (path > LONGEST_SAFE_PATH) return true;
        path = openBrackets.at(-1) ?? 0;
        break;
      }
      default: {
        if (path > LONGEST_SAFE_PATH) return true;
        path = openBrackets.pop() ?? 0;
      }
    }
  }
  return path + text.length - end > LONGEST_SAFE_PATH;
}
