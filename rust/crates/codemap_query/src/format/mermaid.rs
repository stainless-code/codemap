use codemap_answers::Row;
use codemap_recipes::Recipe;
use rustc_hash::FxHashMap;

use super::text;

/// More, and nobody can read the diagram.
const MOST_EDGES: usize = 50;

/// A flowchart from rows with `from`, `to` and perhaps `label`.
pub fn mermaid(rows: &[Row], recipe: Option<&Recipe>) -> Result<String, String> {
    if rows.len() > MOST_EDGES {
        let by = recipe.map_or("(ad-hoc SQL)", |recipe| &recipe.id);
        return Err(format!(
            "[mermaid] {by} produced {} edges (> {MOST_EDGES}). Auto-truncation is out of scope (would be a verdict, not an output mode). Scope the input via 'LIMIT {MOST_EDGES}', '--via <backend>' (impact), or 'WHERE from_path LIKE …' (recipe / ad-hoc).",
            rows.len()
        ));
    }
    let mut ids: FxHashMap<&str, usize> = FxHashMap::default();
    let mut lines = vec!["flowchart LR".to_owned()];
    for row in rows {
        let (Some(from), Some(to)) = (text(row, "from"), text(row, "to")) else {
            continue;
        };
        let [from, to] = [from, to].map(|name| {
            let next = ids.len();
            *ids.entry(name).or_insert_with(|| {
                lines.push(format!("  n{next}[{}]", quoted(name)));
                next
            })
        });
        let label = text(row, "label").map(|label| format!("|{}|", quoted(label)));
        lines.push(format!("  n{from} --> {} n{to}", label.unwrap_or_default()));
    }
    Ok(lines.join("\n"))
}

fn quoted(label: &str) -> String {
    format!("\"{}\"", label.replace('\\', r"\\").replace('"', "\\\""))
}
