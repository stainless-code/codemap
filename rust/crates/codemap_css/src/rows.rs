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

#[derive(Debug, Default, Serialize)]
pub struct Stylesheet {
    pub variables: Vec<CssVariable>,
    pub classes: Vec<CssClass>,
    pub keyframes: Vec<CssKeyframes>,
    pub imports: Vec<CssImport>,
}
