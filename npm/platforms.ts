import list from "./platforms.json" with { type: "json" };

export interface Platform {
  /** What Rust calls it. */
  target: string;
  /** `os`, `cpu` and `libc` as in a package.json. */
  os: string;
  cpu: string;
  libc?: string;
  /** Without this one there is no release. */
  required?: boolean;
  /** The part of the name of its archive after the version. */
  archive?: string;
}

export const PLATFORMS: readonly Platform[] = list;

export const PACKAGE = "@stainless-code/codemap";

export function packageName({ os, cpu, libc }: Platform): string {
  return [PACKAGE, os, cpu, ...(libc ? [libc] : [])].join("-");
}

export function programFile({ os }: Platform): string {
  return os === "win32" ? "codemap.exe" : "codemap";
}
