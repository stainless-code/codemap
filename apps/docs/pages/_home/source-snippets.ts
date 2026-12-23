export interface CliSnippet {
  id: string;
  lang: string;
  code: string;
}

/** Single hero CLI example — no live demo islands. */
export const cliSnippet: CliSnippet = {
  id: "find-references",
  lang: "bash",
  code: "codemap query --recipe find-references --params name=createCodemap",
};
