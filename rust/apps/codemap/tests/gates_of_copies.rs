//! The gate for copied functions that the docs show, with the cases of #446.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use project::{Step, codemap};
use rayon::prelude::*;
use serde_json::json;

const TOTAL: &str = "export function total(rows: Row[], limit: number) {
  let sum = 0;
  for (const row of rows) {
    if (row.state === 'open' && row.amount > limit) {
      sum += row.amount * row.count;
    } else if (row.state === 'late') {
      sum += row.amount * 2 + row.fee;
    }
  }
  report('total', sum, rows.length);
  return Math.round(sum * 100) / 100;
}
";

type Files<'a> = &'a [(&'a str, &'a str)];

/// Whether a gate stops the change from the one state of the files to the other.
fn stops(recipe: &str, before: Files, after: Files) -> bool {
    let (_folder, root) = project::make(true);
    let config = json!({
        "clones": { "enabled": recipe == "clones" },
        "gates": [{
            "name": "New copies", "recipe": recipe, "scope": "introduced", "max": 0, "level": "error"
        }]
    });
    let commit = |delete: Files, write: Files| {
        let mut files: serde_json::Map<_, _> =
            write.iter().map(|(path, text)| ((*path).to_owned(), json!(text))).collect();
        files.insert(".codemap/config.json".to_owned(), json!(config.to_string()));
        files
            .insert("other.ts".to_owned(), json!(format!("export const files = {};", write.len())));
        let delete: Vec<&str> = delete.iter().map(|(path, _)| *path).collect();
        for step in [
            json!({ "delete": delete }),
            json!({ "write": files, "commitAllAt": "2026-01-01T12:00:00Z" }),
        ] {
            serde_json::from_value::<Step>(step).unwrap().apply(&root);
        }
    };
    commit(&[], before);
    commit(before, &[after, &[("change.ts", "export const change = 1;\n")]].concat());
    let answer = codemap(&root, &["gate", "--base", "HEAD~1"]);
    assert!(answer.out.starts_with("Gates: "), "{}{}", answer.out, answer.err);
    answer.code != Some(0)
}

#[test]
fn a_new_copy_stops_a_change_and_an_old_one_does_not() {
    let long = TOTAL.replace(
        "  return",
        "  audit(rows, sum);\n  store.save('sum', sum, Date.now());\n  notify(limit, sum);\n  return",
    );
    let fixed = TOTAL.replace("* 2 +", "* 3 +");
    let moved = format!("// The total.\n\nexport const unit = 1;\n{TOTAL}");
    let two: Files = &[("src/a.ts", TOTAL), ("src/b.ts", TOTAL)];
    let long_and_short: Files = &[("src/a.ts", &long), ("src/b.ts", TOTAL)];
    let both_long: Files = &[("src/a.ts", &long), ("src/b.ts", &long)];
    let cases: [(&str, Files, Files, bool); 9] = [
        ("a first copy", &two[..1], two, true),
        ("a third copy", two, &[two[0], two[1], ("src/c.ts", TOTAL)], true),
        ("a longer copy", long_and_short, both_long, true),
        ("a renamed file", two, &[two[0], ("src/z.ts", TOTAL)], false),
        ("a moved file", two, &[two[0], ("lib/b.ts", TOTAL)], false),
        ("a copy less", two, &two[..1], false),
        ("lines that move", two, &[two[0], ("src/b.ts", &moved)], false),
        ("a fix in one copy", two, &[two[0], ("src/b.ts", &fixed)], false),
        ("a shorter copy", both_long, long_and_short, false),
    ];
    cases.par_iter().for_each(|&(name, before, after, expected)| {
        assert_eq!(stops("duplicates", before, after), expected, "duplicates: {name}");
        // What is left of a changed copy is a new block, see the guide.
        let is_changed_copy = matches!(name, "a fix in one copy" | "a shorter copy");
        assert_eq!(stops("clones", before, after), expected || is_changed_copy, "clones: {name}");
    });
}
