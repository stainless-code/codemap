//! Short commands for some recipes. They take all options of `query`.

const ALIASES: [(&str, &[&str]); 5] = [
    ("no-callers", &["exported-functions-without-callers"]),
    ("deprecated", &["deprecated-symbols"]),
    ("boundaries", &["rule-violations", "--params", "kind=boundary"]),
    ("most-imported", &["fan-in"]),
    ("least-covered", &["exports-by-coverage"]),
];

/// The recipe behind a command, with its parameters.
pub(crate) fn recipe_of(command: &str) -> Option<&'static [&'static str]> {
    ALIASES.iter().find(|(alias, _)| *alias == command).map(|(_, recipe)| *recipe)
}

pub(crate) fn as_query(rest: &[String]) -> Vec<String> {
    let (command, options) = rest.split_first().map_or(("", rest), |(first, rest)| (first, rest));
    let recipe = recipe_of(command).unwrap_or_default().iter().map(|part| (*part).to_owned());
    let start = ["query", "--recipe"].map(str::to_owned);
    start.into_iter().chain(recipe).chain(options.iter().cloned()).collect()
}

pub(crate) fn help(alias: &str) -> String {
    let recipe = recipe_of(alias).unwrap_or_default();
    let (all, id) = (recipe.join(" "), recipe.first().copied().unwrap_or_default());
    format!(
        "Usage: codemap {alias} [query flags...]

Alias for `codemap query --recipe {all}` — every flag accepted by
`codemap query` passes through (--json, --format sarif|annotations|mermaid|diff|diff-json|codeclimate|badge,
--badge-style markdown|json, --ci, --summary, --changed-since <ref>, --group-by owner|directory|package,
--ephemeral, --params key=value, --save-baseline[=name], --baseline[=name]).

Run `codemap query --help` for the full flag reference, or
`codemap query --print-sql {id}` to see the recipe SQL."
    )
}
