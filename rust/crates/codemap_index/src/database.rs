use codemap_db::find_foreign;
use codemap_project::{Config, Refusal, state};

use crate::Problem;

/// Refuses to work with a file that isn't an index, and says what leads there.
/// [`codemap_db::open`] refuses it too, but doesn't know the config.
pub fn check_database(config: &Config) -> Result<(), Problem> {
    let Some(foreign) = find_foreign(&config.database)? else { return Ok(()) };
    let way_out = if config.database == config.state_dir.join(state::DATABASE) {
        "Move it to another place, or choose another folder with `--state-dir`."
    } else {
        "The setting `databasePath` in the codemap config leads there. Choose another path."
    };
    Err(Refusal(format!("codemap: {foreign} {way_out}")).into())
}
