//! The result for other programs.

use std::path::Path;

use codemap_query::format::{Folder, Gate, gate_annotations, gate_sarif};
use serde_json::Value;

use super::result::{CountedGate, GateOutcome, GateResult};
use crate::pr_comment::render_gates;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Sarif,
    Annotations,
    Markdown,
}

impl GateResult {
    /// `root` is the project.
    pub fn to_format(&self, format: Format, root: &Path) -> String {
        let failed: Vec<(&CountedGate, Value)> = self
            .gates
            .iter()
            .filter(|gate| gate.is_failed())
            .filter_map(|gate| match gate {
                GateOutcome::Counted(gate) => Some((gate, gate.max.into())),
                GateOutcome::Broken(_) => None,
            })
            .collect();
        let failed: Vec<Gate> = failed
            .iter()
            .map(|(gate, max)| Gate {
                name: &gate.name,
                level: gate.level.name(),
                count: usize::try_from(gate.count).unwrap_or(usize::MAX),
                in_words: gate.counted.as_deref(),
                max,
                rows: &gate.rows,
            })
            .collect();
        match format {
            Format::Sarif => {
                gate_sarif(&failed, &Folder::of(root), &self.notices(), &self.errors())
            }
            Format::Annotations => {
                gate_annotations(&failed, &Folder::of(root), &self.notices(), &self.errors())
            }
            Format::Markdown => render_gates(self),
        }
    }
}
