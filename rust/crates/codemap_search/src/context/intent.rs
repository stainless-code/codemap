use std::sync::LazyLock;

use regex::Regex;

/// What somebody wants to do, and what helps with it.
#[derive(Debug)]
pub(super) struct Intent {
    words: &'static str,
    pub(super) name: &'static str,
    pub(super) recipes: &'static [&'static str],
    pub(super) hint: &'static str,
}

/// The first one with a word of the text counts.
const INTENTS: [Intent; 7] = [
    Intent {
        words: r"hotspot|churn|refactor priority|risky to refactor|high.?churn|change.?often",
        name: "churn",
        recipes: &["churn-complexity", "symbols-by-crap-score", "fan-in"],
        hint: "churn-complexity ranks files by Git churn × complexity; the alias `most-imported` is fan-in, files by importer count.",
    },
    Intent {
        words: r"refactor|rename|restructur|extract|move\b",
        name: "refactor",
        recipes: &[
            "churn-complexity",
            "fan-in",
            "fan-out",
            "find-barrel-files",
            "deprecated-symbols",
        ],
        hint: "churn-complexity ranks files by Git churn × complexity; fan-in counts who imports a file, fan-out what it imports.",
    },
    Intent {
        words: r"bug|fix|debug|error|crash|broken|regress",
        name: "debug",
        recipes: &["fan-in", "deprecated-symbols"],
        hint: "`sample_markers` has the TODO/FIXME notes and deprecated-symbols the deprecated code still in use; fan-in counts how many files a change can reach directly.",
    },
    Intent {
        words: r"delete dead|dead code|coverage confirmed|confirmed dead|remove unused",
        name: "cleanup",
        recipes: &["exported-functions-without-callers", "unimported-exports"],
        hint: "exported-functions-without-callers: coverage_pct 0 means the measured tests never ran the function, null that it was not measured (load with ingest-coverage). Both list what nothing uses. `include_uncertain=1` adds what something may use, with `why` and `seen_at`.",
    },
    Intent {
        words: r"test|coverage|spec|mock",
        name: "test",
        recipes: &["files-largest", "fan-in", "symbols-by-crap-score"],
        hint: "fan-in counts importers per file; symbols-by-crap-score combines complexity with measured coverage (load it with ingest-coverage).",
    },
    Intent {
        words: r"add|implement|create|new feature|introduce|build",
        name: "feature",
        recipes: &["find-barrel-files", "fan-out"],
        hint: "find-barrel-files shows where exports are collected; fan-out shows the dependency reach of starting points.",
    },
    Intent {
        words: r"explore|understand|read|tour|map|overview",
        name: "explore",
        recipes: &["index-summary", "fan-in", "files-largest", "fan-out"],
        hint: "Start with index-summary for shape, fan-in for hubs, then drill into files-largest.",
    },
];

const OTHER: Intent = Intent {
    words: "",
    name: "other",
    recipes: &["index-summary", "fan-in", "files-largest"],
    hint: "No specific category matched — the index-summary / fan-in / files-largest triple is a safe default.",
};

pub(super) const EXPLORE: &str = "explore";

impl Intent {
    pub(super) fn of(text: &str) -> &'static Self {
        static WORDS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
            let words = INTENTS.iter().map(|intent| Regex::new(intent.words));
            words.collect::<Result<_, _>>().expect("valid patterns")
        });
        let text = text.to_lowercase();
        let place = WORDS.iter().position(|words| words.is_match(&text));
        place.map_or(&OTHER, |place| &INTENTS[place])
    }
}
