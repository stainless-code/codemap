/// Short commands for some recipes, with the options they stand for.
pub const ALIASES: [(&str, &[&str]); 5] = [
    ("no-callers", &["exported-functions-without-callers"]),
    ("deprecated", &["deprecated-symbols"]),
    ("boundaries", &["rule-violations", "--params", "kind=boundary"]),
    ("most-imported", &["fan-in"]),
    ("least-covered", &["exports-by-coverage"]),
];
