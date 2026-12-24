import { describe, expect, it } from "bun:test";

import { DiskAnswers } from "./disk-answers";

describe("DiskAnswers", () => {
  it("answers from disk on every call until keep()", () => {
    const answers = new DiskAnswers();
    let calls = 0;
    const find = () => ++calls;
    expect(answers.get("q", find)).toBe(1);
    expect(answers.get("q", find)).toBe(2);
  });

  it("keeps each question's first answer while keeping", () => {
    const answers = new DiskAnswers();
    answers.keep();
    let calls = 0;
    const find = () => ++calls;
    expect(answers.get("q", find)).toBe(1);
    expect(answers.get("q", find)).toBe(1);
    expect(answers.get("other", find)).toBe(2);
  });

  it("refresh() asks the disk again but keeps on keeping", () => {
    const answers = new DiskAnswers();
    answers.keep();
    let calls = 0;
    const find = () => ++calls;
    expect(answers.get("q", find)).toBe(1);
    answers.refresh();
    expect(answers.get("q", find)).toBe(2);
    expect(answers.get("q", find)).toBe(2);
  });

  it("refresh() without keep() is a no-op", () => {
    const answers = new DiskAnswers();
    answers.refresh();
    let calls = 0;
    const find = () => ++calls;
    expect(answers.get("q", find)).toBe(1);
    expect(answers.get("q", find)).toBe(2);
  });

  it("forget() stops keeping", () => {
    const answers = new DiskAnswers();
    answers.keep();
    let calls = 0;
    const find = () => ++calls;
    expect(answers.get("q", find)).toBe(1);
    answers.forget();
    expect(answers.get("q", find)).toBe(2);
    expect(answers.get("q", find)).toBe(3);
  });
});
