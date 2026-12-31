/**
 * Describes a project for rust-analyzer without running any code of it.
 *
 *   bun rust/crates/codemap_crates/judge/describe.ts <folder> <sysroot> > <folder>/rust-project.json
 *   cd <folder> && rust-analyzer scip . --output project.scip
 *
 * Given a `Cargo.toml`, rust-analyzer would run build scripts and macros. `sysroot` is
 * what `rustc --print sysroot` gives, with the component `rust-src`.
 */
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";

interface Target {
  name: string;
  kind: string[];
  src_path: string;
  edition: string;
}

interface Dependency {
  name: string;
  kind: string | null;
  rename: string | null;
}

interface Package {
  name: string;
  manifest_path: string;
  features: Record<string, unknown>;
  dependencies: Dependency[];
  targets: Target[];
}

const LINUX = [
  "test",
  "debug_assertions",
  "unix",
  'target_family="unix"',
  'target_os="linux"',
  'target_arch="x86_64"',
  'target_pointer_width="64"',
  'target_has_atomic="64"',
  'target_has_atomic="ptr"',
  'panic="unwind"',
];

const [folder, sysroot] = process.argv.slice(2);
if (!folder || !sysroot)
  throw new Error("usage: describe.ts <folder> <sysroot>");
const root = resolve(folder);
const asked = ["metadata", "--no-deps", "--format-version", "1", "--offline"];
const { stdout, stderr, status } = spawnSync("cargo", asked, {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 2 ** 30,
});
if (status !== 0) throw new Error(stderr);
const { packages } = JSON.parse(stdout) as { packages: Package[] };

const is_library = ({ kind }: Target) =>
  kind.some((one) => one.includes("lib") || one === "proc-macro");
const in_code = (name: string) => name.replaceAll("-", "_");

const all = packages.flatMap((owner) =>
  owner.targets.map((target) => ({ owner, target })),
);
const libraries = new Map(
  all.flatMap(({ owner, target }, at) =>
    is_library(target)
      ? [[owner.name, { crate: at, name: in_code(target.name) }] as const]
      : [],
  ),
);

const crates = all.map(({ owner, target }, at) => {
  const deps = new Map<string, number>();
  for (const { name, kind, rename } of owner.dependencies) {
    const library = libraries.get(name);
    // Two libraries can need each other for their tests.
    if (!library || library.crate === at || (kind && is_library(target)))
      continue;
    deps.set(rename ? in_code(rename) : library.name, library.crate);
  }
  const own = libraries.get(owner.name);
  if (own && !is_library(target)) deps.set(own.name, own.crate);
  const place = dirname(owner.manifest_path);
  const features = Object.keys(owner.features).map(
    (name) => `feature="${name}"`,
  );
  return {
    display_name: target.name,
    root_module: target.src_path,
    edition: target.edition,
    cfg: [...LINUX, ...features],
    is_workspace_member: true,
    is_proc_macro: target.kind.includes("proc-macro"),
    source: { include_dirs: [place], exclude_dirs: [join(place, "target")] },
    env: { CARGO_MANIFEST_DIR: place },
    deps: [...deps].map(([name, crate]) => ({ crate, name })),
  };
});
const sysroot_src = join(sysroot, "lib/rustlib/src/rust/library");
console.log(JSON.stringify({ sysroot, sysroot_src, crates }, null, 2));
