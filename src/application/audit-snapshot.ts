import { sep } from "node:path";

import { missingFilesMessage, readLocalHistory, runGit } from "./git-tree";

// External: git-lfs run by checkout would download pointer targets an
// audit never reads; `lfs.skipSmudge` passes a real git-lfs's pointers
// through (the `GIT_LFS_SKIP_SMUDGE` env var instead makes its process
// filter re-clean them), the `cat` override covers a missing git-lfs, and
// `filter.lfs.process` stays put because an empty value makes it fail.
const CHECKOUT_OPTIONS = [
  "-c",
  "lfs.skipSmudge=true",
  "-c",
  "filter.lfs.smudge=cat",
  "-c",
  "filter.lfs.clean=cat",
  "-c",
  "core.longpaths=true",
];

export function extractCommitFiles(opts: {
  gitTop: string;
  sha: string;
  prefixSegments: string[];
  withJsonOutsidePrefix: boolean;
  destRoot: string;
  indexPath: string;
}): string | null {
  const failed = (stage: string, stderr: string): string => {
    const missing = missingFilesMessage(opts.sha.slice(0, 10), stderr);
    if (missing !== undefined) return `codemap audit: ${missing}`;
    const reason = stderr.trim();
    return `codemap audit: git ${stage} failed for sha ${opts.sha}${
      reason ? ` (${reason})` : ""
    }.`;
  };
  const env = { GIT_INDEX_FILE: opts.indexPath };

  const readTree = runGit(opts.gitTop, ["read-tree", opts.sha], { env });
  if (readTree.status !== 0) return failed("read-tree", readTree.stderr);

  // External: latin1 maps every byte to one character and back, so a name
  // with non-ASCII, a line break or a leading `-` reaches checkout-index
  // verbatim; `-z` keeps git from quoting.
  const listing = runGit(
    opts.gitTop,
    ["ls-tree", "-r", "-z", "--name-only", opts.sha],
    { encoding: "latin1" },
  );
  if (listing.status !== 0) return failed("ls-tree", listing.stderr);
  const prefix = Buffer.from(opts.prefixSegments.join("/"), "utf8").toString(
    "latin1",
  );
  const underPrefix = (name: string): boolean =>
    opts.prefixSegments.length === 0 ||
    name === prefix ||
    name.startsWith(`${prefix}/`);
  const names = listing.stdout
    .split("\0")
    .filter(
      (name) =>
        name !== "" &&
        (underPrefix(name) ||
          (opts.withJsonOutsidePrefix && name.endsWith(".json"))),
    );
  if (!names.some(underPrefix)) return null;

  if (readLocalHistory(opts.gitTop) !== "contents") {
    const download = downloadContents(opts);
    if (download.status !== 0) return failed("diff-tree", download.stderr);
  }

  const prefixPath = `${opts.destRoot.split(sep).join("/")}/`;
  const input = Buffer.from(
    names.map((name) => `${name}\0`).join(""),
    "latin1",
  );
  const checkout = runGit(
    opts.gitTop,
    [
      ...CHECKOUT_OPTIONS,
      "checkout-index",
      "-f",
      "-z",
      "--stdin",
      `--prefix=${prefixPath}`,
    ],
    { env, input },
  );
  return checkout.status === 0
    ? null
    : failed("checkout-index", checkout.stderr);
}

/**
 * External: in a partial clone `git checkout-index` downloads the missing files
 * one by one, a diff downloads them all at once.
 */
function downloadContents(opts: {
  gitTop: string;
  sha: string;
  prefixSegments: string[];
  withJsonOutsidePrefix: boolean;
}) {
  const emptyTree = runGit(opts.gitTop, [
    "hash-object",
    "-t",
    "tree",
    "--stdin",
  ]).stdout.trim();
  const prefix = opts.prefixSegments.join("/");
  return runGit(opts.gitTop, [
    "diff-tree",
    "-r",
    "--shortstat",
    emptyTree,
    opts.sha,
    "--",
    prefix === "" ? "." : `:(literal)${prefix}`,
    ...(opts.withJsonOutsidePrefix ? [":(glob)**/*.json"] : []),
  ]);
}
