//! A plan in words.

use std::fmt;

use codemap_recipes::Anchor;
use serde_json::Value;

use crate::{BadPath, NeedsAll, Note, Plan, Problem, Unusable};

impl fmt::Display for Plan<'_> {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        writeln!(out, "recipe: {}", self.recipe.id)?;
        writeln!(out, "anchor: {}", self.anchor.name())?;
        let values = self.recipe.params().iter().filter_map(|param| {
            let value = self.values.get(&param.name)?;
            let text = value.as_str().map_or_else(|| value.to_string(), str::to_owned);
            Some(format!("{}={text}", param.name))
        });
        let values: Vec<String> = values.collect();
        let values = if values.is_empty() { "(none)".to_owned() } else { values.join(", ") };
        writeln!(out, "params: {values}")?;
        for note in &self.notes {
            writeln!(out, "{note}")?;
        }
        let files = match &self.files {
            Ok(files) => files,
            Err(reason) => return write!(out, "mode: full — {reason}"),
        };
        let count = files.len();
        write!(out, "mode: scoped ({count} file{})", if count == 1 { "" } else { "s" })?;
        if let Some(reason) = self.unusable {
            let (problem, advice) = reason.in_words();
            write!(out, "\nnote: {problem} — {}{advice}", self.source_on_disk())?;
        }
        if files.is_empty() {
            write!(
                out,
                "\nnote: no file matched the anchor value, so a scoped index would need nothing."
            )?;
        }
        files.iter().try_for_each(|file| write!(out, "\n  {file}"))
    }
}

impl Plan<'_> {
    fn source_on_disk(&self) -> &'static str {
        if self.needs_only_mentions() {
            "the files came from a text search for the name."
        } else if self.anchor == Anchor::Symbol {
            "symbol matches came from a text scan of the include set; one-hop neighbours were resolved on disk."
        } else {
            "imports and importers were resolved from the files on disk."
        }
    }
}

impl Unusable {
    fn in_words(self) -> (&'static str, &'static str) {
        match self {
            Self::Missing => ("no index at the configured database path", ""),
            Self::Incomplete => (
                "the index at the configured database path has no planner tables this plan reads",
                " Run a full index to plan from it.",
            ),
            Self::Stale => (
                "the index at the configured database path is older than the checkout",
                " Re-index to plan from it.",
            ),
            Self::Legacy => (
                "the index at the configured database path predates a column this plan reads",
                " Re-index to plan from it.",
            ),
            Self::Unreadable => (
                "the index at the configured database path could not be opened read-only",
                " Check the database file before trusting a scoped plan.",
            ),
        }
    }
}

impl fmt::Display for NeedsAll {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        out.write_str(match self {
            Self::Always => "whole-repo recipe; it needs a complete index, not a scoped one.",
            Self::NoValue => "no anchor value was supplied for this run, so the recipe reads the whole repo and needs a complete index.",
            Self::AllValuesDropped => "every anchor value supplied for this run was dropped (see the notes above), so the recipe reads the whole repo and needs a complete index.",
            Self::UnresolvedImports => "an importer of a deleted file uses a specifier no project mapping expands, so a scoped index could miss it; this run needs a complete index.",
            Self::WalkWithoutIndex => "this recipe walks a graph past the anchor's one hop, which the planner can only read from an existing index; index the repo first to plan this run.",
            Self::NamePattern => "this recipe matches the name with a pattern rather than one exact value, so the files it reads cannot be enumerated from the anchor; run it against the whole repo.",
            Self::NameNotInText => "a text search cannot find every file that can hold this name (`default`, or a name that is not a plain identifier), so this run needs a complete index.",
            Self::NameTooCommon => "more than a quarter of the repo's files mention this name, so a full index is as fast as a scoped one.",
            Self::CallsWithoutProvenance => "the index's `calls` table predates `provenance`, which this recipe's call walk filters on; re-index to add the column, or run the recipe against the whole repo.",
        })
    }
}

impl fmt::Display for Note {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        let (what, problem) = match self.problem {
            BadPath::Outside => {
                ("path", "is outside the project root — it is not read and not planned.")
            }
            BadPath::LinkToOutside => (
                "path",
                "is a symlink to a target outside the project root — it is not read and not planned.",
            ),
            BadPath::Link => (
                "path",
                "is a symbolic link or passes through one — links are skipped and it is not read or planned.",
            ),
            BadPath::Missing => ("path", "is not a file in this project — it is not planned."),
            BadPath::Folder => (
                "path",
                "is a directory, not a file — this anchor names exact files, so it is not planned.",
            ),
            BadPath::StartsNoFile => {
                ("prefix", "matches no included file in this project — it is not planned.")
            }
        };
        write!(out, "note: anchor {what} {} {problem}", Value::from(&*self.path))
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Refusal(refusal) => refusal.fmt(out),
            Self::Index(error) => out.write_str(&codemap_db::message(error)),
            Self::Reading(problem) => problem.fmt(out),
        }
    }
}
