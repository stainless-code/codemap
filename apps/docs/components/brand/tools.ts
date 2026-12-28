import type { ToolMark } from "./drawings";

/** The tools of Stainless Code, in the order and with the questions of stainless-code.com. */
export const TOOLS: readonly {
  mark: ToolMark;
  name: string;
  question: string;
  /** The colored part of the logo, on paper and in the dark. */
  color: { light: string; dark: string };
}[] = [
  {
    mark: "codemap",
    name: "Codemap",
    question: "Who calls this function?",
    color: { light: "#2f62f0", dark: "#7ea2ff" },
  },
  {
    mark: "persist",
    name: "Persist",
    question: "Is my saved state back yet?",
    color: { light: "#eba900", dark: "#ffd25e" },
  },
  {
    mark: "layers",
    name: "Layers",
    question: "Can I open a dialog from here?",
    color: { light: "#0fa389", dark: "#54dcc3" },
  },
  {
    mark: "lossless",
    name: "Lossless",
    question: "What did we decide earlier?",
    color: { light: "#7a57f2", dark: "#b6a1ff" },
  },
  {
    mark: "verdict",
    name: "Verdict",
    question: "Can this merge?",
    color: { light: "#e0402f", dark: "#ff8a7b" },
  },
];

export const COMPANY_SITE = "https://stainless-code.com";
