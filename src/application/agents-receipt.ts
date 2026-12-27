import { join } from "node:path";

import { pathTraversesSymlinkOutsideRoot } from "../path-containment";
import { CODEMAP_VERSION } from "../version";
import { readIfThere, writeAllOrNothing } from "./agents-files";
import type { Change } from "./agents-files";
import type { Created } from "./agents-parts";

export interface Written {
  sha256: string;
  created?: Created;
}

type WrittenByName = Readonly<Record<string, Written>>;

interface Content {
  tool: "codemap";
  version: string;
  wrote: WrittenByName;
}

function parse(text: string): Content | undefined {
  try {
    const content = JSON.parse(text) as Partial<Content> | null;
    const isReceipt =
      typeof content?.wrote === "object" && content.wrote !== null;
    return isReceipt ? (content as Content) : undefined;
  } catch {
    return undefined;
  }
}

export class Receipt {
  readonly file: string;
  readonly leadsOut: boolean;
  private content: Content | undefined;

  constructor(
    skills: string,
    private readonly boundary: string,
  ) {
    this.file = join(skills, "codemap", ".codemap-managed");
    this.leadsOut = pathTraversesSymlinkOutsideRoot(boundary, this.file);
    const text = this.leadsOut ? undefined : readIfThere(this.file);
    if (text === undefined) return;
    this.content = parse(text);
    if (this.content === undefined) {
      throw new Error(
        `codemap: ${this.file} can't be read. Delete that folder and run \`codemap agents install\` again.`,
      );
    }
  }

  get version(): string | undefined {
    return this.content?.version;
  }

  get names(): string[] {
    return Object.keys(this.content?.wrote ?? {});
  }

  written(name: string): Written | undefined {
    const wrote = this.content?.wrote ?? {};
    return Object.hasOwn(wrote, name) ? wrote[name] : undefined;
  }

  record(name: string, written: Written, change?: Change): void {
    const wrote = { ...this.content?.wrote, [name]: written };
    this.save({ tool: "codemap", version: CODEMAP_VERSION, wrote }, change);
  }

  forget(name: string, change?: Change): void {
    if (this.content === undefined) return;
    const { [name]: _forgotten, ...wrote } = this.content.wrote;
    const isEmpty = Object.keys(wrote).length === 0;
    this.save(isEmpty ? undefined : { ...this.content, wrote }, change);
  }

  private save(content: Content | undefined, change?: Change): void {
    const text = content && `${JSON.stringify(content, null, 2)}\n`;
    const receipt = { file: this.file, content: text };
    writeAllOrNothing(this.boundary, change ? [change, receipt] : [receipt]);
    this.content = content;
  }
}
