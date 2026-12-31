//! `impact Shape.width` for a `type Shape = { width: number }`, whose members are no
//! symbols.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_impact::{Impact, ImpactQuestion, find_impact};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;

const TYPES: &str = "\
export type Shape = { width: number; draw(): void };
export type Card = Shape & { title: string };
export interface Face { width: number }
export type Mode = { kind: 'a'; run: string } | { kind: 'b' };
";
const USES: &str = "\
import type { Card, Face, Mode, Shape } from './types';
export const wide = (shape: Shape) => shape.width;
export const taken = ({ width }: Shape) => width;
export const drawn = (shape: Shape) => shape.draw();
export const other = (it: any) => it.width;
export const title = (card: Card) => card.title;
export const face = (it: Face) => it.width;
export const also = ({ width }: Face) => width;
export const mode = (it: Mode) => it.kind === 'a' && it.run;
";

fn ask(target: &str) -> Result<Impact, String> {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    let state = root.join(".codemap");
    fs::create_dir(&state).unwrap();
    for (file, code) in [
        ("package.json", "{}"),
        ("types.ts", TYPES),
        ("uses.ts", USES),
        ("view.tsx", "const Box = (_: any) => null;\nexport const view = <Box width={1} />;\n"),
    ] {
        fs::write(root.join(file), code).unwrap();
    }
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let index = open_current(&config, &need, &mut |_| ()).unwrap();
    let question = ImpactQuestion { target, ..ImpactQuestion::default() };
    find_impact(&index.db, Some(&config), &question).map_err(|problem| problem.to_string())
}

/// `file:line`, with a `?` where only the name fits.
fn uses_of(target: &str) -> Vec<String> {
    let impact = ask(target).unwrap();
    let place = |row: &codemap_impact::ImpactMatch| {
        let mark = if row.by_name { "?" } else { "" };
        format!("{}:{}{mark}", row.file_path, row.line_start.unwrap())
    };
    impact.matches.iter().map(place).collect()
}

#[test]
fn a_member_of_a_type_has_its_uses() {
    let rest = ["uses.ts:3?", "uses.ts:5?", "uses.ts:7?", "uses.ts:8?", "view.tsx:2?"];
    assert_eq!(uses_of("Shape.width"), [&["uses.ts:2"][..], &rest].concat());
    // The same as for an interface.
    let rest = ["uses.ts:2?", "uses.ts:3?", "uses.ts:5?", "uses.ts:8?", "view.tsx:2?"];
    assert_eq!(uses_of("Face.width"), [&["uses.ts:7"][..], &rest].concat());
    assert_eq!(uses_of("Shape.draw"), ["uses.ts:4"]);
    assert_eq!(uses_of("Card.title"), ["uses.ts:6"]);
    assert_eq!(uses_of("Mode.kind"), ["uses.ts:9"]);
    assert_eq!(uses_of("Mode.run"), ["uses.ts:9"]);
    let answer = ask("Shape.width").unwrap().to_string();
    for expected in [
        "`Shape.width` is a member of a type. The name is used in 6 lines of 2 files.",
        "Lines that build an object with `width: …` are not listed.",
    ] {
        assert!(answer.contains(expected), "{answer}");
    }
}

#[test]
fn a_name_that_only_a_type_has_says_which() {
    assert_eq!(
        ask("draw").unwrap_err(),
        "`draw` is only a member of `Shape` (types.ts:1). Ask for it with the name of the type: `Shape.draw`."
    );
    let nowhere = ask("Shape.height").unwrap_err();
    assert!(nowhere.starts_with("No indexed file defines"), "{nowhere}");
}
