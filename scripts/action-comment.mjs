import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { posix } from "node:path";

const {
  BASELINE,
  COMMAND,
  COMMIT,
  GITHUB_RUN_ID,
  GITHUB_STEP_SUMMARY,
  IS_FORK,
  MARKDOWN_PATH,
  MODE,
  PARAMS,
  PULL_REQUEST,
  RECIPE,
  WORKING_DIRECTORY,
} = process.env;

const LIST = `query($pullRequest: ID!, $endCursor: String) {
  node(id: $pullRequest) {
    ... on PullRequest {
      comments(first: 100, after: $endCursor) {
        nodes { id body viewerDidAuthor }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
const CREATE = `mutation($id: ID!, $body: String!) {
  addComment(input: { subjectId: $id, body: $body }) { clientMutationId }
}`;
const UPDATE = `mutation($id: ID!, $body: String!) {
  updateIssueComment(input: { id: $id, body: $body }) { clientMutationId }
}`;
const DELETE = `mutation($id: ID!) {
  deleteIssueComment(input: { id: $id }) { clientMutationId }
}`;

const folder = posix.join(WORKING_DIRECTORY, ".");
const keyOfThisUse = createHash("sha256")
  .update(JSON.stringify([folder, MODE, RECIPE, PARAMS, BASELINE, COMMAND]))
  .digest("hex")
  .slice(0, 16);
const MARK = new RegExp(`^<!-- codemap ${keyOfThisUse} (\\d+) -->`);

function gh(query, args, input) {
  const { error, status, stdout, stderr } = spawnSync(
    "gh",
    ["api", "graphql", "-f", `query=${query}`, ...args],
    { input, encoding: "utf8", maxBuffer: 1 << 30 },
  );
  if (error) throw error;
  if (status !== 0) throw new Error(stderr.trim());
  return stdout;
}

function listComments() {
  const lines = gh(LIST, [
    "--paginate",
    "-f",
    `pullRequest=${PULL_REQUEST}`,
    "--jq",
    ".data.node.comments.nodes[] | select(.viewerDidAuthor) | {id, body}",
  ]);
  return lines
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .flatMap(({ id, body }) => {
      const run = MARK.exec(body)?.[1];
      return run === undefined ? [] : [{ id, run: BigInt(run) }];
    });
}

const write = (query, id, body) =>
  gh(query, ["-f", `id=${id}`, "-F", "body=@-"], body);

function deleteCopy({ id }) {
  try {
    gh(DELETE, ["-f", `id=${id}`]);
  } catch (error) {
    console.log(`Couldn't delete a copy of the comment: ${error.message}`);
  }
}

/**
 * External: GitHub runs a workflow for two pushes at once, and has no way to
 * create a comment only when there is none. So the later run keeps the first
 * and deletes the rest, and the earlier run only takes back its own copy.
 */
function comment({ markdown, is_empty }) {
  const where = folder === "." ? "" : `, folder \`${folder}\``;
  const body = `<!-- codemap ${keyOfThisUse} ${GITHUB_RUN_ID} -->\nFor commit ${COMMIT}${where}\n\n${markdown}`;
  const run = BigInt(GITHUB_RUN_ID);
  let comments = listComments();
  const isNew = comments.length === 0;
  if (isNew) {
    if (is_empty) return "Nothing to say about this change, so no comment.";
    write(CREATE, PULL_REQUEST, body);
    comments = listComments();
  }
  const [first, ...copies] = comments;
  if (comments.some((other) => other.run > run)) {
    if (isNew) copies.filter((copy) => copy.run === run).forEach(deleteCopy);
    return "A later run has already written the comment.";
  }
  if (first !== undefined && (!isNew || copies.length > 0)) {
    write(UPDATE, first.id, body);
  }
  copies.forEach(deleteCopy);
  return isNew ? "Created the comment." : "Updated the comment.";
}

function explain({ message }) {
  const [level, hint] =
    IS_FORK === "true"
      ? ["notice", "GitHub gives a pull request from a fork a read-only token."]
      : ["warning", "The job needs the permission `pull-requests: write`."];
  const text = `codemap action: no comment on the pull request. ${hint} The report is in the summary of this run. gh said: ${message}`;
  const escaped = text
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  return `::${level}::${escaped}`;
}

const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
appendFileSync(GITHUB_STEP_SUMMARY, `${report.markdown}\n`);
if (MARKDOWN_PATH) writeFileSync(MARKDOWN_PATH, `${report.markdown}\n`);
if (PULL_REQUEST) {
  let outcome;
  try {
    outcome = comment(report);
  } catch (error) {
    outcome = explain(error);
  }
  console.log(outcome);
}
