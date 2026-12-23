import { expect, it } from "bun:test";

import { createBusyPaths } from "./busy-paths";

function watchChanges(every: number, seconds: number) {
  let time = 0;
  const paths = createBusyPaths(() => time);
  const change = (path: string, at: number) => {
    time = at;
    paths.sawChange(path);
  };
  for (let at = 0; at <= seconds * 1000; at += every) change("state.json", at);
  const wait = (at: number) => {
    time = at;
  };
  return { paths, change, wait, end: time };
}

it("knows a file that is written all the time", () => {
  for (const every of [30, 400]) {
    expect(watchChanges(every, 9).paths.isBusy("state.json")).toBe(false);
    expect(watchChanges(every, 11).paths.isBusy("state.json")).toBe(true);
  }
});

it("does not take a file for busy that is saved every few seconds", () => {
  expect(watchChanges(2_000, 60).paths.isBusy("state.json")).toBe(false);
});

it("forgets a busy file after a pause, and never mixes files", () => {
  const { paths, change, end } = watchChanges(100, 20);
  change("src/a.ts", end);
  expect(paths.isBusy("src/a.ts")).toBe(false);
  change("state.json", end + 5_000);
  expect(paths.isBusy("state.json")).toBe(false);
});

it("forgets a busy file once its writes stop, without any other change", () => {
  const { paths, wait, end } = watchChanges(100, 20);
  wait(end + 1_500);
  expect(paths.isBusy("state.json")).toBe(false);
});
