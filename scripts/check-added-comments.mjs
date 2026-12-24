#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path/posix";
import { parseArgs } from "node:util";

import { parseSync } from "oxc-parser";

const CHECKED_FILE = /^(?:src|scripts)\/.*\.(?:ts|mts|mjs|js)$/;
const PUBLIC_ENTRY = "src/index.ts";

const LINK = /https?:\/\/\S|#\d+\b/;
const TODO = /\b(?:TODO|FIXME)\b\s*[:(]/;
const LEGAL = /\bcopyright\b|\bSPDX-License-Identifier\b|\blicensed under\b/i;
const EXTERNAL = /^External: \w/;
const TYPE_TAG =
  /@(?:type|typedef|param|returns?|template|callback|property|import|satisfies)\b/;
const BARE_DIRECTIVE =
  /^(?:@ts-check$|\/ <reference |[@#]__PURE__$|(?:prettier|oxfmt)-ignore$|(?:eslint|oxlint)-enable\b)/;
const SUPPRESSION =
  /^(?:@ts-(?:expect-error|ignore|nocheck)|(?:eslint|oxlint)-disable)/;
const SUPPRESSION_WITH_REASON =
  /^@ts-(?:expect-error|ignore|nocheck)\W+\w|^(?:eslint|oxlint)-disable.*\s--\s+\w/s;

const ADVICE = {
  comment:
    'Say it with a name, a type, a smaller function or a test; if something outside this repository forces the code, link it or start with "External: <what forces it>".',
  suppression:
    'Give the reason: "-- <reason>" after a lint rule, plain words after @ts-expect-error.',
  todo: "Open an issue and link it here, for example TODO(#123).",
};

function git(args, input) {
  return spawnSync("git", args, { input, maxBuffer: Infinity });
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parse(file, text) {
  return parseSync(file, text, {
    lang: /\.m?js$/.test(file) ? "jsx" : "ts",
  });
}

function isDirective(text) {
  return BARE_DIRECTIVE.test(text) || SUPPRESSION.test(text);
}

function startsItsLine(source, offset) {
  return /(?:^|\n)[ \t]*$/.test(source.slice(0, offset));
}

function joinLineComments(source, comments) {
  const joined = [];
  for (const { type, value, start, end } of comments) {
    const isHashbang = source.startsWith("#!", start);
    if (isHashbang) continue;
    const text = value.replace(/^[ \t]*\*+/gm, "").trim();
    const isProseLine =
      type === "Line" && !isDirective(text) && startsItsLine(source, start);
    const previous = joined.at(-1);
    if (
      isProseLine &&
      previous?.isProseLine &&
      /^\r?\n[ \t]*$/.test(source.slice(previous.end, start))
    ) {
      previous.text += `\n${text}`;
      previous.end = end;
    } else {
      const isDoc = type === "Block" && value.startsWith("*");
      joined.push({ text, start, end, isDoc, isProseLine });
    }
  }
  return joined;
}

function sentencesOf(text) {
  return text
    .split(/(?<=[.!?])\s+|\n\s*\n/)
    .map((sentence) => sentence.replace(/\s+/g, " ").trim());
}

function wordsOf(sentence) {
  return sentence.match(/[\p{L}\p{N}_]+/gu)?.join(" ") ?? sentence;
}

function readBlobs(commit) {
  const listed = git(["ls-tree", "-r", "-z", "--name-only", commit]);
  const files = listed.stdout
    .toString()
    .split("\0")
    .filter((file) => CHECKED_FILE.test(file));
  const { stdout } = git(
    ["cat-file", "--batch"],
    files.map((file) => `${commit}:${file}\n`).join(""),
  );
  let offset = 0;
  return files.map((file) => {
    const headerEnd = stdout.indexOf("\n", offset);
    const size = Number(
      stdout.toString("utf8", offset, headerEnd).split(" ")[2],
    );
    const textStart = headerEnd + 1;
    offset = textStart + size + 1;
    return {
      file,
      source: stdout.toString("utf8", textStart, textStart + size),
    };
  });
}

function sentencesByFile(commit) {
  return new Map(
    readBlobs(commit).map(({ file, source }) => [
      file,
      joinLineComments(source, parse(file, source).comments)
        .flatMap(({ text }) => sentencesOf(text))
        .map(wordsOf),
    ]),
  );
}

function onlyLostWords(sentence, oldSentence) {
  const words = sentence.split(" ");
  let found = 0;
  for (const oldWord of oldSentence.split(" "))
    if (oldWord === words[found]) found++;
  return found === words.length;
}

function resolveSource(from, specifier) {
  const path = join(dirname(from), specifier.replace(/\.m?js$/, ""));
  return [path, `${path}/index`]
    .flatMap((name) => [`${name}.ts`, `${name}.mts`, `${name}.mjs`])
    .find((file) => existsSync(file));
}

function findPublicNames() {
  const namesByFile = new Map();
  const visit = (file, wanted) => {
    const names = namesByFile.get(file) ?? new Set();
    if (names.has(wanted)) return;
    namesByFile.set(file, names.add(wanted));
    const { staticExports } = parse(file, readFileSync(file, "utf8")).module;
    for (const entry of staticExports.flatMap(({ entries }) => entries)) {
      const exported = entry.exportName.name;
      if (exported !== null && wanted !== "*" && exported !== wanted) continue;
      names.add(exported).add(entry.localName.name);
      const target =
        entry.moduleRequest && resolveSource(file, entry.moduleRequest.value);
      if (target)
        visit(
          target,
          exported === null ? wanted : (entry.importName.name ?? "*"),
        );
    }
  };
  visit(PUBLIC_ENTRY, "*");
  return namesByFile;
}

let publicNames;

function childNodes(node) {
  return Object.values(node)
    .flat()
    .filter((value) => typeof value?.type === "string");
}

function isHidden(node) {
  return (
    node.type === "BlockStatement" ||
    node.type === "StaticBlock" ||
    node.accessibility === "private" ||
    node.key?.type === "PrivateIdentifier"
  );
}

function describesVisibleNode(node, comment) {
  if (isHidden(node)) return false;
  const next = childNodes(node).find((child) => comment.end <= child.end);
  return !next || describesVisibleNode(next, comment);
}

function isPublicDoc(file, program, comment) {
  publicNames ??= findPublicNames();
  const names = publicNames.get(file);
  const statement = program.body.find((node) => comment.end <= node.end);
  if (!names || !statement) return false;
  const declaration = statement.declaration ?? statement;
  const declared = declaration.declarations ??
    declaration.specifiers ?? [declaration];
  return (
    declared.some((node) => names.has(node.id?.name ?? node.exported?.name)) &&
    describesVisibleNode(statement, comment)
  );
}

function adviceFor(file, program, comment) {
  const { text, isDoc } = comment;
  if (LINK.test(text)) return undefined;
  if (TODO.test(text)) return ADVICE.todo;
  if (SUPPRESSION.test(text))
    return SUPPRESSION_WITH_REASON.test(text) ? undefined : ADVICE.suppression;
  if (BARE_DIRECTIVE.test(text) || LEGAL.test(text) || EXTERNAL.test(text))
    return undefined;
  const isType = /\.m?js$/.test(file) && TYPE_TAG.test(text);
  if (isDoc && (isType || isPublicDoc(file, program, comment)))
    return undefined;
  return ADVICE.comment;
}

function listChangedFiles(commit) {
  const fields = git([
    "diff",
    "--name-status",
    "-z",
    "-M",
    "--diff-filter=d",
    commit,
  ])
    .stdout.toString()
    .split("\0");
  const files = [];
  while (fields.length > 1) {
    const [status, oldFile] = fields.splice(0, 2);
    const file = status.startsWith("R") ? fields.shift() : oldFile;
    if (CHECKED_FILE.test(file)) files.push({ file, oldFile });
  }
  return files;
}

function lineAt(source, offset) {
  return source.slice(0, offset).split("\n").length;
}

const { base } = parseArgs({
  options: { base: { type: "string", default: "origin/main" } },
}).values;

const mergeBase = git(["merge-base", base, "HEAD"]).stdout.toString().trim();
if (!mergeBase)
  fail(
    `No common commit of ${base} and HEAD. Fetch ${base} with its history, or name another one with --base <ref>.`,
  );

const changedFiles = listChangedFiles(mergeBase);

const problems = [];
const suspects = [];
for (const { file, oldFile } of changedFiles) {
  const source = readFileSync(file, "utf8");
  const { program, comments, errors } = parse(file, source);
  if (errors.length > 0) {
    problems.push(
      `${file}: does not parse, so its comments are unchecked: ${errors[0].message}`,
    );
    continue;
  }
  for (const comment of joinLineComments(source, comments)) {
    const advice = adviceFor(file, program, comment);
    if (advice)
      suspects.push({
        oldFile,
        place: `${file}:${lineAt(source, comment.start)}`,
        text: comment.text,
        advice,
      });
  }
}

const oldSentences =
  suspects.length > 0 ? sentencesByFile(mergeBase) : new Map();
const known = new Set([...oldSentences.values()].flat());
for (const { oldFile, place, text, advice } of suspects) {
  const added = sentencesOf(text).filter((sentence) => {
    const words = wordsOf(sentence);
    return (
      !known.has(words) &&
      !oldSentences.get(oldFile)?.some((old) => onlyLostWords(words, old))
    );
  });
  if (added.length > 0)
    problems.push(`${place}: ${added.join(" ")}\n  ${advice}`);
}

if (problems.length > 0)
  fail(
    `${problems.join("\n")}\n\n${problems.length} to fix. The rule: .agents/rules/authoring-discipline.md`,
  );
console.log(
  `No unwanted new comments in ${changedFiles.length} changed files.`,
);
