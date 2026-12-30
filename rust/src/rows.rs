use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct CssVariable {
    pub name: String,
    pub value: Option<String>,
    pub scope: &'static str,
    pub line_number: u32,
}

#[derive(Debug, Serialize)]
pub struct CssClass {
    pub name: String,
    pub is_module: bool,
    pub line_number: u32,
}

#[derive(Debug, Serialize)]
pub struct CssKeyframes {
    pub name: String,
    pub line_number: u32,
}

#[derive(Debug, Serialize)]
pub struct CssImport {
    pub source: String,
    pub line_number: u32,
}

#[derive(Debug, Serialize)]
pub struct Marker {
    pub line_number: u32,
    pub kind: String,
    pub content: String,
    pub column_start: u32,
    pub column_end: u32,
}

#[derive(Debug, Serialize)]
pub struct Suppression {
    pub line_number: u32,
    pub recipe_id: String,
}

#[derive(Debug, Default, Serialize)]
pub struct Stylesheet {
    pub variables: Vec<CssVariable>,
    pub classes: Vec<CssClass>,
    pub keyframes: Vec<CssKeyframes>,
    pub imports: Vec<CssImport>,
}
