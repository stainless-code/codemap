import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface FakeComment {
  id: string;
  body: string;
  isOwn: boolean;
}

interface GitHub {
  comments: FakeComment[];
  error?: string;
  createdByAnotherRunBefore?: FakeComment[];
  createdByAnotherRunAfter?: FakeComment[];
  writes: string[];
}

export function writeCommand(path: string, code: string): void {
  writeFileSync(path, `#!/usr/bin/env node\n${code}`);
  chmodSync(path, 0o755);
}

export function fakeGh(
  folder: string,
  start: Partial<Omit<GitHub, "writes">> = {},
) {
  const file = join(folder, "github.json");
  const read = (): GitHub => JSON.parse(readFileSync(file, "utf8")) as GitHub;
  const write = (state: Partial<GitHub>): void =>
    writeFileSync(file, JSON.stringify({ comments: [], writes: [], ...state }));
  write(start);
  writeCommand(join(folder, "gh"), `(${runAsGh})(${JSON.stringify(file)});`);
  return {
    env: { PATH: `${folder}${delimiter}${process.env["PATH"]}` },
    read,
    change: (changes: Partial<GitHub>): void =>
      write({ ...read(), writes: [], ...changes }),
  };
}

function runAsGh(file: string): void {
  const fs = process.getBuiltinModule("node:fs");
  const state = JSON.parse(fs.readFileSync(file, "utf8")) as GitHub;
  const args = process.argv.slice(2);
  const field = (name: string): string | undefined =>
    args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  const fail = (message: string): never => {
    console.error(`gh: ${message}`);
    process.exit(1);
  };
  const query = field("query") ?? fail("no query");
  const id = field("id") ?? "";
  const readBody = (): string => {
    const text = fs.readFileSync(0, "utf8");
    return text.length > 65_536 ? fail("Body is too long") : text;
  };
  const place = (): number => {
    const at = state.comments.findIndex((comment) => comment.id === id);
    return at < 0 ? fail(`Could not resolve to a node with '${id}'`) : at;
  };
  if (state.error !== undefined) fail(state.error);
  if (query.startsWith("query")) {
    const isWhole = args.includes("--paginate");
    for (const { isOwn, ...comment } of state.comments.slice(
      0,
      isWhole ? undefined : 100,
    )) {
      if (isOwn) console.log(JSON.stringify(comment));
    }
  } else if (query.includes("addComment")) {
    state.writes.push("create");
    state.comments.push(
      ...(state.createdByAnotherRunBefore ?? []),
      { id: "created", body: readBody(), isOwn: true },
      ...(state.createdByAnotherRunAfter ?? []),
    );
  } else if (query.includes("updateIssueComment")) {
    state.writes.push(`update ${id}`);
    state.comments[place()]!.body = readBody();
  } else {
    state.writes.push(`delete ${id}`);
    state.comments.splice(place(), 1);
  }
  fs.writeFileSync(file, JSON.stringify(state));
}
