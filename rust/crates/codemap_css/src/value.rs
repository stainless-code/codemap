use lightningcss::properties::custom::{EnvironmentVariableName, Token, TokenList, TokenOrValue};
use lightningcss::values::color::CssColor;

use codemap_text::js;

pub(crate) fn text_of(tokens: &TokenList) -> String {
    let texts: Vec<_> = tokens.0.iter().map(token_text).collect();
    texts.join(" ")
}

fn number(value: f32) -> String {
    js::number(f64::from(value))
}

fn token_text(token: &TokenOrValue) -> String {
    match token {
        TokenOrValue::Length(length) => {
            let (value, unit) = length.to_unit_value();
            format!("{}{unit}", number(value))
        }
        TokenOrValue::Color(color) => color_text(color),
        TokenOrValue::Var(variable) => format!("var({})", variable.name.ident.0),
        TokenOrValue::Env(variable) => match &variable.name {
            EnvironmentVariableName::Custom(name) => format!("env({})", name.ident.0),
            name => format!("env({})", name.name()),
        },
        TokenOrValue::Token(token) => match token {
            Token::Ident(text)
            | Token::AtKeyword(text)
            | Token::Hash(text)
            | Token::IDHash(text)
            | Token::UnquotedUrl(text)
            | Token::WhiteSpace(text)
            | Token::Comment(text)
            | Token::Function(text)
            | Token::BadUrl(text)
            | Token::BadString(text) => text.to_string(),
            Token::String(text) => format!("\"{text}\""),
            Token::Delim(c) => c.to_string(),
            Token::Number { value, .. } => number(*value),
            Token::Percentage { unit_value, .. } => number(*unit_value),
            Token::Dimension { value, unit, .. } => format!("{}{unit}", number(*value)),
            Token::Comma => ",".to_owned(),
            _ => String::new(),
        },
        _ => String::new(),
    }
}

fn color_text(color: &CssColor) -> String {
    if let CssColor::RGBA(rgba) = color {
        return format!("rgb({}, {}, {})", rgba.red, rgba.green, rgba.blue);
    }
    let json = serde_json::to_value(color).expect("a color is plain data");
    js::stringify(&json)
}
