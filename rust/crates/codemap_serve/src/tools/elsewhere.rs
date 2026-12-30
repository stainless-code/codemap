//! An agent can move into another worktree while its server stays where it was.
//! About files there, "no test" or "no match" would be wrong and look right.

use codemap_index::{checkout_without_importers, other_checkout};
use codemap_project::Config;
use serde_json::Value;

use crate::answer::Failure;

/// The arguments that can name a file or a folder.
const PLACES: [&str; 6] = ["paths", "target", "in", "names", "from", "to"];

/// Refuses a path of another checkout, unless its files are in this index.
pub(super) fn refuse(config: &Config, args: &Value) -> Result<(), Failure> {
    let given = PLACES.iter().filter_map(|name| Some((*name, args.get(name)?)));
    let named = given.flat_map(|(argument, value)| {
        let texts = match value {
            Value::Array(all) => all.iter().filter_map(Value::as_str).collect(),
            value => value.as_str().into_iter().collect::<Vec<_>>(),
        };
        texts.into_iter().map(move |text| (argument, text))
    });
    for (argument, path) in named.filter(|(_, text)| text.contains(['/', '\\'])) {
        // Only `affected` has it.
        let find = if argument == "paths" { checkout_without_importers } else { other_checkout };
        if let Some(checkout) = find(config, path) {
            let (checkout, root) = (checkout.display(), config.root.display());
            return Err(Failure::new(
                400,
                format!(
                    "codemap: \"{path}\" belongs to another checkout, {checkout}, which isn't in this index. This server answers for {root}. For the other one, run `codemap --root {checkout} …` in a shell, or start a server there."
                ),
            ));
        }
    }
    Ok(())
}
