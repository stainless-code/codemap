import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { fakeGh, writeCommand } from "../src/test-helpers/fake-gh";
import {
  commitProjectFiles,
  initGitRepository,
} from "../src/test-helpers/git-repo";
import { runAction } from "../src/test-helpers/run-action";
import { tempDirs } from "../src/test-helpers/temp-dirs";

// External: Windows starts `gh` only as a program (.exe), not as a script.
const it = test.skipIf(process.platform === "win32");

const makeDir = tempDirs();
const temp = makeDir("codemap-comment-");
const COMMIT = "1a2b3c4d5e6f708192a3b4c5d6e7f80910111213";

const workspace = makeDir("codemap-comment-project-");
initGitRepository(workspace);
const base = commitProjectFiles(workspace, "base", {
  "a.ts": "",
  "packages/app/b.ts": "",
});

const project = makeDir("codemap-comment-fake-");
const report = (markdown, is_empty = false) =>
  writeCommand(
    join(project, "codemap"),
    `console.log(${JSON.stringify(JSON.stringify({ markdown, is_empty }))});`,
  );

function run(
  gh,
  { inputs = {}, env = {}, github = {}, pullRequest = {} } = {},
) {
  const { status, stdout, summary } = runAction({
    temp,
    workspace,
    codemapCommand: join(project, "codemap"),
    inputs,
    env: { ...gh.env, ...env },
    githubContext: {
      event_name: "pull_request",
      repository: "acme/shop",
      token: "token",
      event: {
        pull_request: {
          node_id: "PR_7",
          base: { sha: base },
          head: { sha: COMMIT, repo: { full_name: "acme/shop" } },
          ...pullRequest,
        },
      },
      ...github,
    },
  });
  return { status, summary, last: stdout.trim().split("\n").at(-1) };
}

const makeGh = (start) => fakeGh(makeDir("codemap-gh-"), start);
const textOf = ({ body }) => body.split("\n").slice(1).join("\n");

function markWrittenBy(runId, inputs) {
  const gh = makeGh();
  report("text");
  run(gh, { inputs, env: { GITHUB_RUN_ID: runId } });
  return gh.read().comments[0].body.split("\n")[0];
}
const own = (id, runId, inputs) => ({
  id,
  body: `${markWrittenBy(runId, inputs)}\nFor commit 0\n\nold`,
  isOwn: true,
});

it("creates one comment and updates it on the next run", () => {
  const gh = makeGh();
  report("first");
  const created = run(gh);
  expect(created).toMatchObject({ status: 0, last: "Created the comment." });
  expect(created.summary).toBe("first\n");
  const [comment] = gh.read().comments;
  expect(comment.body).toMatch(/^<!-- codemap [0-9a-f]{16} 100 -->\n/);
  expect(textOf(comment)).toBe(`For commit ${COMMIT}\n\nfirst`);

  report("second");
  expect(run(gh, { env: { GITHUB_RUN_ID: "101" } }).last).toBe(
    "Updated the comment.",
  );
  expect(gh.read().writes).toEqual(["create", "update created"]);
  expect(gh.read().comments.map(textOf)).toEqual([
    `For commit ${COMMIT}\n\nsecond`,
  ]);
});

it("creates it again when somebody deleted it", () => {
  const gh = makeGh();
  report("text");
  run(gh);
  gh.change({ comments: [] });
  expect(run(gh).last).toBe("Created the comment.");
  expect(gh.read().comments).toHaveLength(1);
});

it("finds it behind more than 100 comments and leaves those of others", () => {
  const stolen = { ...own("stolen", "100"), isOwn: false };
  const others = Array.from({ length: 150 }, (_, i) => ({
    id: `other-${i}`,
    body: i === 0 ? stolen.body : `comment ${i}`,
    isOwn: i % 2 === 1,
  }));
  const gh = makeGh({ comments: [...others, own("mine", "99")] });
  report("new");
  expect(run(gh).last).toBe("Updated the comment.");
  expect(gh.read().writes).toEqual(["update mine"]);
});

describe("a change without anything to say", () => {
  it("gets no comment", () => {
    const gh = makeGh();
    report("nothing", true);
    const { status, last, summary } = run(gh);
    expect({ status, last }).toEqual({
      status: 0,
      last: "Nothing to say about this change, so no comment.",
    });
    expect(gh.read().writes).toEqual([]);
    expect(summary).toBe("nothing\n");
  });

  it("updates a comment that says something old", () => {
    const gh = makeGh({ comments: [own("mine", "99")] });
    report("nothing", true);
    run(gh);
    expect(textOf(gh.read().comments[0])).toEndWith("nothing");
  });
});

describe("runs at once", () => {
  const ids = (gh) => gh.read().comments.map(({ id }) => id);

  it("the later run keeps the first comment and deletes the other", () => {
    const gh = makeGh({ comments: [own("one", "99"), own("two", "99")] });
    report("new");
    run(gh);
    expect(gh.read().writes).toEqual(["update one", "delete two"]);
    expect(textOf(gh.read().comments[0])).toEndWith("new");
  });

  it("the earlier run leaves the comment of a later one", () => {
    const gh = makeGh({ comments: [own("later", "101")] });
    report("old");
    expect(run(gh).last).toBe("A later run has already written the comment.");
    expect(gh.read().writes).toEqual([]);
  });

  it("the earlier run takes back its copy behind a later comment", () => {
    const later = own("later", "101");
    report("old");
    const behind = makeGh({ createdByAnotherRunBefore: [later] });
    run(behind);
    expect(ids(behind)).toEqual(["later"]);

    const first = makeGh({ createdByAnotherRunAfter: [later] });
    run(first);
    expect(ids(first)).toEqual(["created", "later"]);
  });

  it("two jobs of one run end with one comment", () => {
    const gh = makeGh({ createdByAnotherRunAfter: [own("other-job", "100")] });
    report("text");
    run(gh);
    expect(ids(gh)).toEqual(["created"]);
  });
});

it("has a comment for each folder and each kind of report", () => {
  const gh = makeGh();
  report("text");
  const uses = [
    {},
    { "working-directory": "packages/app" },
    { mode: "changes", "pr-comment": "true" },
    { mode: "recipe", recipe: "fan-in", "pr-comment": "true" },
    { mode: "recipe", recipe: "fan-out", "pr-comment": "true" },
  ];
  for (const inputs of [...uses, ...uses]) {
    run(gh, { inputs });
    const { comments, ...rest } = gh.read();
    gh.change({
      ...rest,
      comments: comments.map((comment, i) => ({ ...comment, id: `c${i}` })),
    });
  }
  const { comments } = gh.read();
  expect(comments).toHaveLength(5);
  expect(textOf(comments[1])).toBe(
    `For commit ${COMMIT}, folder \`packages/app\`\n\ntext`,
  );
  expect(markWrittenBy("1", { "working-directory": "./packages/app/" })).toBe(
    markWrittenBy("1", { "working-directory": "packages/app" }),
  );
});

describe("a comment that can't be written", () => {
  const READ_ONLY = "Resource not accessible by integration";

  it("doesn't fail the run and names the permission", () => {
    const { status, last, summary } = run(makeGh({ error: READ_ONLY }));
    expect(status).toBe(0);
    expect(last).toBe(
      `::warning::codemap action: no comment on the pull request. The job needs the permission \`pull-requests: write\`. The report is in the summary of this run. gh said: gh: ${READ_ONLY}`,
    );
    expect(summary).not.toBe("");
  });

  it("is only a notice for a pull request from a fork", () => {
    const fork = { full_name: "someone/shop" };
    for (const repo of [fork, null]) {
      const { status, last } = run(makeGh({ error: READ_ONLY }), {
        pullRequest: { head: { sha: COMMIT, repo } },
      });
      expect(status).toBe(0);
      expect(last).toStartWith(
        "::notice::codemap action: no comment on the pull request. GitHub gives a pull request from a fork a read-only token.",
      );
    }
  });

  it("keeps a message with several lines in one annotation", () => {
    const { last } = run(makeGh({ error: "100%\n::error::no" }));
    expect(last).toEndWith("gh said: gh: 100%25%0A::error::no");
  });
});

it("comments only on a pull request and only when asked", () => {
  const gh = makeGh();
  report("text");
  run(gh, { inputs: { "pr-comment": "false" } });
  run(gh, { inputs: { mode: "changes" } });
  run(gh, { inputs: { mode: "recipe", recipe: "fan-in" } });
  run(gh, { github: { event_name: "push", event: {} }, inputs: { base } });
  expect(gh.read()).toEqual({ comments: [], writes: [] });
});

it("has room for its own lines above the longest report", () => {
  const gh = makeGh();
  const folder = `packages/${"a-long-folder-name/".repeat(20)}`;
  commitProjectFiles(workspace, "folder", { [`${folder}c.ts`]: "" });
  report("x".repeat(65_536 - 512));
  expect(run(gh, { inputs: { "working-directory": folder } }).last).toBe(
    "Created the comment.",
  );
});
