//! The files that the npm package brings are those that the types in Rust give.

use std::path::Path;
use std::{env, fs};

const FOLDER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../npm/codemap/types");

#[test]
fn the_npm_package_has_the_types_of_now() {
    let schema = serde_json::to_string_pretty(&codemap_types::answers()).unwrap() + "\n";
    for (name, now) in
        [("answers.schema.json", schema), ("answers.d.ts", codemap_types::answers_for_typescript())]
    {
        let file = Path::new(FOLDER).join(name);
        if env::var_os("UPDATE_TYPES").is_some() {
            fs::write(&file, now).unwrap();
        } else {
            let written = fs::read_to_string(&file).unwrap_or_default().replace("\r\n", "\n");
            assert!(written == now, "{name} is out of date: run `just types`");
        }
    }
}
