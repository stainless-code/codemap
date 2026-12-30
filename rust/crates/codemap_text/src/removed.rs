const LOAD_CHURN_FILE: &str =
    r#"set "churn": { "file": "<path>" } in the Codemap config, which reads the same JSON"#;
const USE_GIT_APPLY: &str = "use `git apply`";
const USE_SEARCH: &str = "use `codemap search <text>`, or the tool `search` over MCP and HTTP";

/// Commands, options and tools of earlier versions, and what to use instead.
const REMOVED: [(&str, &str); 12] = [
    ("apply_rows", "use `apply` with the argument `rows`"),
    ("--diff-input", USE_GIT_APPLY),
    ("--with-fts", USE_SEARCH),
    ("apply_diff_input", USE_GIT_APPLY),
    (
        "audit",
        "use `changes` for what a change touched, `gate` for limits, and `query` with a saved baseline to compare rows",
    ),
    ("ingest-churn", LOAD_CHURN_FILE),
    ("ingest_churn", LOAD_CHURN_FILE),
    ("node", "use `explore`, which has the source, callers, callees and neighbouring files"),
    ("snippet", "use `codemap show <name> --source`, or the tool `show` with `source: true`"),
    ("symbols", "use `show`, which gives the same rows"),
    (
        "validate",
        "every question updates the index first, and `git status` lists the changed files",
    ),
    ("with_fts", USE_SEARCH),
];

const RENAMED: [(&str, &str); 3] = [
    ("coverage-gaps", "least-covered"),
    ("dead-code", "no-callers"),
    ("hotspots", "most-imported"),
];

/// Something for a command that has another name now.
pub fn renamed_message(command: &str) -> Option<String> {
    let (_, now) = RENAMED.iter().find(|(old, _)| *old == command)?;
    Some(format!("\"{command}\" is now called \"{now}\"."))
}

/// Something for a name that an earlier version had.
pub fn removed_message(name: &str) -> Option<String> {
    let (_, instead) = REMOVED.iter().find(|(removed, _)| *removed == name)?;
    Some(format!("\"{name}\" was removed: {instead}."))
}
