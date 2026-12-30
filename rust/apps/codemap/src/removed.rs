//! Names that are gone, and what to use instead.

const USE_GIT_APPLY: &str = "use `git apply`";
const USE_SEARCH: &str = "use `codemap search <text>`, or the tool `search` over MCP and HTTP";

const REMOVED: [(&str, &str); 2] = [("--diff-input", USE_GIT_APPLY), ("--with-fts", USE_SEARCH)];

pub(crate) fn message(name: &str) -> Option<String> {
    let (_, instead) = REMOVED.iter().find(|(removed, _)| *removed == name)?;
    Some(format!("\"{name}\" was removed: {instead}."))
}
