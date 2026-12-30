import { afterEach, beforeEach } from "bun:test";
import { appendFileSync } from "node:fs";

let isInTest = false;
let hasAsked = false;
let hasAskedBefore = false;

/** A test asks the Rust program, as a command or as a server. */
export function noteStart(): void {
  if (isInTest) hasAsked = true;
  else hasAskedBefore = true;
}

/**
 * For `count-outside.ts`: a test that never asks the Rust program says nothing
 * about it, also when it passes. One line for each test: `1` if it asked, `2` if
 * something asked before the tests of the file, so that this one may use that
 * answer, and else `0`.
 */
export function noteEachTest(): void {
  const file = process.env["CODEMAP_ASKED"];
  if (file === undefined) return;
  beforeEach(() => {
    isInTest = true;
    hasAsked = false;
  });
  afterEach(() => {
    isInTest = false;
    appendFileSync(file, hasAsked ? "1\n" : hasAskedBefore ? "2\n" : "0\n");
  });
}
