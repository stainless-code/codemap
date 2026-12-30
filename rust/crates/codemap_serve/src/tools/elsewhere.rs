//! An agent can move into another worktree while its server stays where it was.
//! About files there, "no test" or "no match" would be wrong and look right.

use codemap_index::other_checkout;
use codemap_project::Config;
use serde_json::Value;

use crate::answer::Failure;

/// The arguments that can name a file or a folder.
const PLACES: [&str; 6] = ["paths", "target", "in", "names", "from", "to"];

/// Refuses a path of another checkout, unless its files are in this index.
pub(super) fn refuse(config: &Config, args: &Value) -> Result<(), Failure> {
    let named = PLACES.iter().filter_map(|name| args.get(name)).flat_map(|value| match value {
        Value::Array(all) => all.iter().filter_map(Value::as_str).collect(),
        value => value.as_str().into_iter().collect::<Vec<_>>(),
    });
    for path in named.filter(|name| name.contains(['/', '\\'])) {
        if let Some(checkout) = other_checkout(config, path) {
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
