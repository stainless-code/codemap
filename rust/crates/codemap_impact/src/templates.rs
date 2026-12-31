//! Templates of Django, Jinja and the like, which use members of objects from Python:
//! `{{ order.total }}`. They aren't in the index, so they are only read in a project that
//! has them, and only if nothing else is open.

use codemap_mentions::find_in_templates;
use codemap_project::Config;
use rusqlite::Connection;

use crate::Problem;
use crate::place::Place;
use crate::sql::has_rows;

const USES_TEMPLATES: &str = "
    SELECT 1 FROM files f CROSS JOIN imports i ON i.file_path = f.path
    WHERE f.language = 'python' AND i.resolved_path IS NULL AND (
      i.source IN ('django', 'flask', 'jinja2', 'quart', 'tornado.template')
      OR i.source GLOB 'django.*' OR i.source GLOB 'flask.*' OR i.source GLOB 'jinja2.*'
      OR i.source GLOB '*.templating' OR i.source GLOB '*_jinja2')
    LIMIT 1";

/// The lines that may mean each of these members, in their order.
pub fn find_uses_in_templates(
    db: &Connection,
    config: &Config,
    names: &[&str],
) -> Result<Vec<Vec<Place>>, Problem> {
    if names.is_empty() || !has_rows(db, USES_TEMPLATES, [])? {
        return Ok(vec![Vec::new(); names.len()]);
    }
    let found = find_in_templates(config, names)?.into_iter();
    let place = |(file_path, line_start)| Place { file_path, line_start };
    Ok(found.map(|places| places.into_iter().map(place).collect()).collect())
}
