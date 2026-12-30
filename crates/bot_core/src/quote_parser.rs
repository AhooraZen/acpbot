use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

const MAX_RICH_TEXT_DEPTH: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedTelegramQuote {
    pub text: String,
    pub formatted_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_manual: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_rich_message: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_external: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_message_id: Option<i64>,
}

fn deserialize_js_int<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(i)
            } else if let Some(u) = n.as_u64() {
                Ok(i64::try_from(u).unwrap_or(i64::MAX))
            } else if let Some(f) = n.as_f64() {
                if f.is_finite() {
                    Ok(f.trunc() as i64)
                } else {
                    Err(serde::de::Error::custom("non-finite entity offset/length"))
                }
            } else {
                Err(serde::de::Error::custom("invalid numeric offset/length"))
            }
        }
        _ => Err(serde::de::Error::custom("expected numeric offset/length")),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TelegramMessageEntity {
    #[serde(rename = "type")]
    pub entity_type: String,
    #[serde(deserialize_with = "deserialize_js_int")]
    pub offset: i64,
    #[serde(deserialize_with = "deserialize_js_int")]
    pub length: i64,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub custom_emoji_id: Option<String>,
}

#[inline]
fn is_js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        Value::Null => "null".to_string(),
        Value::Array(arr) => arr
            .iter()
            .map(js_value_to_string)
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

#[inline]
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}')
}

#[inline]
fn get_truthy_string(obj: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    obj.get(key)
        .filter(|v| is_js_truthy(v))
        .map(js_value_to_string)
}

fn extract_rich_text_inner(input: &Value, depth: usize) -> String {
    if depth >= MAX_RICH_TEXT_DEPTH {
        return String::new();
    }
    match input {
        Value::String(s) => s.clone(),
        Value::Array(arr) => {
            let mut out = String::new();
            for item in arr {
                out.push_str(&extract_rich_text_inner(item, depth + 1));
            }
            out
        }
        Value::Object(node) => {
            let inner_text = match node.get("text") {
                Some(t) => extract_rich_text_inner(t, depth + 1),
                None => String::new(),
            };
            let node_type = match node.get("type") {
                Some(Value::String(s)) => s.to_ascii_lowercase(),
                _ => String::new(),
            };

            match node_type.as_str() {
                "bold" => format!("**{inner_text}**"),
                "italic" => format!("*{inner_text}*"),
                "underline" => format!("__{inner_text}__"),
                "strikethrough" => format!("~~{inner_text}~~"),
                "spoiler" => format!("||{inner_text}||"),
                "code" => format!("`{inner_text}`"),
                "pre" => match get_truthy_string(node, "language") {
                    Some(lang) => format!("```{lang}\n{inner_text}\n```"),
                    None => format!("```\n{inner_text}\n```"),
                },
                "url" | "text_link" => match get_truthy_string(node, "url") {
                    Some(url) => format!("[{inner_text}]({url})"),
                    None => inner_text,
                },
                "marked" => format!("=={inner_text}=="),
                "mathematical_expression" | "math" => {
                    let expr = match node.get("expression") {
                        Some(Value::String(s)) if !s.is_empty() => s.as_str(),
                        _ => inner_text.as_str(),
                    };
                    format!("${expr}$")
                }
                "superscript" => format!("^({inner_text})"),
                "subscript" => format!("~({inner_text})"),
                _ => {
                    if !inner_text.is_empty() {
                        inner_text
                    } else if let Some(Value::String(v)) = node.get("value") {
                        v.clone()
                    } else if let Some(Value::String(b)) = node.get("body") {
                        b.clone()
                    } else {
                        String::new()
                    }
                }
            }
        }
        _ => String::new(),
    }
}

/// Recursively converts Bot API 10.1+ RichText objects to a Markdown formatted string.
pub fn extract_rich_text_to_markdown(input: &Value) -> String {
    extract_rich_text_inner(input, 0)
}

/// Slices a UTF-16 code-unit buffer using exact JavaScript `String.prototype.slice(start, end)` semantics.
#[inline]
fn js_slice_utf16(utf16: &[u16], start: i64, end: i64) -> String {
    let len = utf16.len() as i64;
    let s = if start < 0 {
        len.saturating_add(start).max(0)
    } else {
        start.min(len)
    };
    let e = if end < 0 {
        len.saturating_add(end).max(0)
    } else {
        end.min(len)
    };
    if e <= s {
        return String::new();
    }
    String::from_utf16_lossy(&utf16[s as usize..e as usize])
}

/// Applies Telegram `MessageEntity` spans (UTF-16 code-unit offsets and lengths) to `text`,
/// converting supported formatting entities to Markdown.
pub fn apply_entities_to_markdown(text: &str, entities: &[TelegramMessageEntity]) -> String {
    if text.is_empty() || entities.is_empty() {
        return text.to_string();
    }

    let mut sorted: Vec<&TelegramMessageEntity> = entities.iter().collect();
    sorted.sort_by(|a, b| {
        a.offset
            .cmp(&b.offset)
            .then_with(|| b.length.cmp(&a.length))
    });

    let utf16: Vec<u16> = text.encode_utf16().collect();
    let utf16_len = utf16.len() as i64;

    let mut result = String::with_capacity(text.len());
    let mut last_index: i64 = 0;

    for entity in sorted {
        if entity.offset < last_index {
            continue;
        }

        if entity.offset > last_index {
            result.push_str(&js_slice_utf16(&utf16, last_index, entity.offset));
        }

        let end_offset = entity.offset.saturating_add(entity.length);
        let span = js_slice_utf16(&utf16, entity.offset, end_offset);

        match entity.entity_type.as_str() {
            "bold" => {
                result.push_str("**");
                result.push_str(&span);
                result.push_str("**");
            }
            "italic" => {
                result.push('*');
                result.push_str(&span);
                result.push('*');
            }
            "code" => {
                result.push('`');
                result.push_str(&span);
                result.push('`');
            }
            "pre" => match entity.language.as_deref().filter(|l| !l.is_empty()) {
                Some(lang) => {
                    result.push_str("```");
                    result.push_str(lang);
                    result.push('\n');
                    result.push_str(&span);
                    result.push_str("\n```");
                }
                None => {
                    result.push_str("```\n");
                    result.push_str(&span);
                    result.push_str("\n```");
                }
            },
            "underline" => {
                result.push_str("__");
                result.push_str(&span);
                result.push_str("__");
            }
            "strikethrough" => {
                result.push_str("~~");
                result.push_str(&span);
                result.push_str("~~");
            }
            "spoiler" => {
                result.push_str("||");
                result.push_str(&span);
                result.push_str("||");
            }
            "text_link" => match entity.url.as_deref().filter(|u| !u.is_empty()) {
                Some(url) => {
                    result.push('[');
                    result.push_str(&span);
                    result.push_str("](");
                    result.push_str(url);
                    result.push(')');
                }
                None => result.push_str(&span),
            },
            "custom_emoji" => {
                result.push_str(&span);
            }
            _ => {
                result.push_str(&span);
            }
        }

        last_index = end_offset;
    }

    if last_index < utf16_len {
        result.push_str(&js_slice_utf16(&utf16, last_index, utf16_len));
    }

    result
}

fn format_chat_origin(chat_obj: &serde_json::Map<String, Value>) -> Option<String> {
    let title = get_truthy_string(chat_obj, "title")?;
    let chat_type = get_truthy_string(chat_obj, "type").unwrap_or_else(|| "Chat".to_string());
    let username = get_truthy_string(chat_obj, "username");
    Some(match username {
        Some(uname) => format!("{chat_type}: \"{title}\" (@{uname})"),
        None => format!("{chat_type}: \"{title}\""),
    })
}

fn extract_js_i64(val: Option<&Value>) -> Option<i64> {
    let v = val?;
    if v.is_null() {
        return None;
    }
    if let Some(i) = v.as_i64() {
        Some(i)
    } else if let Some(u) = v.as_u64() {
        i64::try_from(u).ok()
    } else if let Some(f) = v.as_f64() {
        if f.is_finite() {
            Some(f.trunc() as i64)
        } else {
            None
        }
    } else {
        None
    }
}

/// Comprehensive parser for Telegram Quote formats (TextQuote, RichText Quote, ExternalReply Quote).
pub fn extract_quote_from_message(message: &Value) -> Option<ParsedTelegramQuote> {
    let msg = message.as_object()?;

    let external_reply = msg.get("external_reply");
    let raw_quote = msg.get("quote").filter(|v| !v.is_null()).or_else(|| {
        external_reply
            .and_then(Value::as_object)
            .and_then(|er| er.get("quote"))
            .filter(|v| !v.is_null())
    });

    let raw_quote_truthy = raw_quote.filter(|v| is_js_truthy(v));
    let external_reply_truthy = external_reply.filter(|v| is_js_truthy(v));

    if raw_quote_truthy.is_none() && external_reply_truthy.is_none() {
        return None;
    }

    let mut external_origin: Option<String> = None;
    let mut external_message_id: Option<i64> = None;
    let mut is_external = false;

    if let Some(ext) = external_reply_truthy {
        is_external = true;
        let ext_obj = ext.as_object();
        let origin_obj = ext_obj
            .and_then(|o| o.get("origin"))
            .and_then(Value::as_object);

        external_message_id = extract_js_i64(ext_obj.and_then(|o| o.get("message_id")))
            .or_else(|| extract_js_i64(origin_obj.and_then(|o| o.get("message_id"))));

        if let Some(u) = origin_obj
            .and_then(|o| o.get("sender_user"))
            .filter(|v| is_js_truthy(v))
            .and_then(Value::as_object)
        {
            let first = get_truthy_string(u, "first_name");
            let last = get_truthy_string(u, "last_name");
            let username = get_truthy_string(u, "username");
            let joined = match (first, last) {
                (Some(f), Some(l)) => format!("{f} {l}"),
                (Some(f), None) => f,
                (None, Some(l)) => l,
                (None, None) => String::new(),
            };
            let name = if !joined.is_empty() {
                joined
            } else if let Some(ref uname) = username {
                uname.clone()
            } else {
                "User".to_string()
            };
            let suffix = match username {
                Some(uname) => format!(" (@{uname})"),
                None => String::new(),
            };
            external_origin = Some(format!("User {name}{suffix}"));
        } else if let Some(sender_name) =
            origin_obj.and_then(|o| get_truthy_string(o, "sender_user_name"))
        {
            external_origin = Some(format!("User {sender_name}"));
        } else if let Some(chat_origin) = origin_obj
            .and_then(|o| o.get("chat"))
            .and_then(Value::as_object)
            .and_then(format_chat_origin)
        {
            external_origin = Some(chat_origin);
        } else if let Some(chat_origin) = ext_obj
            .and_then(|o| o.get("chat"))
            .and_then(Value::as_object)
            .and_then(format_chat_origin)
        {
            external_origin = Some(chat_origin);
        } else {
            external_origin = Some("External Source".to_string());
        }
    }

    let Some(quote_val) = raw_quote_truthy else {
        return Some(ParsedTelegramQuote {
            text: String::new(),
            formatted_text: String::new(),
            is_manual: None,
            position: None,
            is_rich_message: None,
            is_external: Some(true),
            external_origin,
            external_message_id,
        });
    };

    let quote_obj = quote_val.as_object();
    let plain_owned = quote_obj
        .and_then(|q| get_truthy_string(q, "text"))
        .unwrap_or_default();
    let plain_text = js_trim(&plain_owned).to_string();

    let rich_texts_val = quote_obj.and_then(|q| q.get("rich_texts"));
    let is_rich = rich_texts_val
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty());

    let rich_markdown = if is_rich {
        rich_texts_val
            .map(|v| js_trim(&extract_rich_text_to_markdown(v)).to_string())
            .unwrap_or_default()
    } else {
        String::new()
    };

    let mut formatted_text = rich_markdown;
    if formatted_text.is_empty() && !plain_text.is_empty() {
        if let Some(entities_arr) = quote_obj
            .and_then(|q| q.get("entities"))
            .and_then(Value::as_array)
        {
            let entities: Vec<TelegramMessageEntity> = entities_arr
                .iter()
                .filter_map(|e| serde_json::from_value::<TelegramMessageEntity>(e.clone()).ok())
                .collect();
            formatted_text = apply_entities_to_markdown(&plain_text, &entities);
        } else {
            formatted_text = plain_text.clone();
        }
    }
    if formatted_text.is_empty() {
        formatted_text = plain_text.clone();
    }

    let final_text = if !plain_text.is_empty() {
        plain_text
    } else if !formatted_text.is_empty() {
        formatted_text
            .chars()
            .filter(|&c| !matches!(c, '*' | '_' | '~' | '`' | '|' | '#'))
            .collect()
    } else {
        String::new()
    };

    if final_text.is_empty() && formatted_text.is_empty() && !is_external {
        return None;
    }

    let out_formatted = if !formatted_text.is_empty() {
        formatted_text
    } else {
        final_text.clone()
    };

    let is_manual = quote_obj
        .and_then(|q| q.get("is_manual"))
        .and_then(Value::as_bool);
    let position = extract_js_i64(quote_obj.and_then(|q| q.get("position")));

    Some(ParsedTelegramQuote {
        text: final_text,
        formatted_text: out_formatted,
        is_manual,
        position,
        is_rich_message: Some(is_rich),
        is_external: Some(is_external),
        external_origin,
        external_message_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn utf16_surrogate_pair_slicing_matches_js() {
        // "😀 hello 🇺🇸 سلام"
        // "😀" = 2 UTF-16 units, " " = 1, "hello" = 5 (indices 3..8), " " = 1, "🇺🇸" = 4 UTF-16 units
        let text = "😀 hello 🇺🇸 سلام";
        let entities = vec![
            TelegramMessageEntity {
                entity_type: "bold".to_string(),
                offset: 3,
                length: 5,
                url: None,
                language: None,
                custom_emoji_id: None,
            },
            TelegramMessageEntity {
                entity_type: "italic".to_string(),
                offset: 9,
                length: 4,
                url: None,
                language: None,
                custom_emoji_id: None,
            },
            TelegramMessageEntity {
                entity_type: "underline".to_string(),
                offset: 14,
                length: 4,
                url: None,
                language: None,
                custom_emoji_id: None,
            },
        ];
        assert_eq!(
            apply_entities_to_markdown(text, &entities),
            "😀 **hello** *🇺🇸* __سلام__"
        );
    }

    #[test]
    fn overlapping_and_adjacent_entities() {
        let text = "abcdefgh";
        let entities = vec![
            TelegramMessageEntity {
                entity_type: "italic".to_string(),
                offset: 0,
                length: 2,
                url: None,
                language: None,
                custom_emoji_id: None,
            },
            TelegramMessageEntity {
                entity_type: "bold".to_string(),
                offset: 0,
                length: 4,
                url: None,
                language: None,
                custom_emoji_id: None,
            },
            TelegramMessageEntity {
                entity_type: "strikethrough".to_string(),
                offset: 2,
                length: 2,
                url: None,
                language: None,
                custom_emoji_id: None,
            },
            TelegramMessageEntity {
                entity_type: "spoiler".to_string(),
                offset: 4,
                length: 4,
                url: None,
                language: None,
                custom_emoji_id: None,
            },
        ];
        // offset 0 length 4 (bold) wins over length 2 (italic) and overlapping offset 2;
        // offset 4 length 4 (spoiler) is adjacent (4 >= 4)
        assert_eq!(
            apply_entities_to_markdown(text, &entities),
            "**abcd**||efgh||"
        );
    }

    #[test]
    fn pre_code_text_link_and_unknown_entities() {
        let text = "fn main() {} link quote";
        let entities = vec![
            TelegramMessageEntity {
                entity_type: "pre".to_string(),
                offset: 0,
                length: 12,
                url: None,
                language: Some("rust".to_string()),
                custom_emoji_id: None,
            },
            TelegramMessageEntity {
                entity_type: "text_link".to_string(),
                offset: 13,
                length: 4,
                url: Some("https://example.com".to_string()),
                language: None,
                custom_emoji_id: None,
            },
            TelegramMessageEntity {
                entity_type: "blockquote".to_string(),
                offset: 18,
                length: 5,
                url: None,
                language: None,
                custom_emoji_id: None,
            },
        ];
        assert_eq!(
            apply_entities_to_markdown(text, &entities),
            "```rust\nfn main() {}\n``` [link](https://example.com) quote"
        );
    }

    #[test]
    fn rich_text_nested_and_special_nodes() {
        let rich = json!([
            { "type": "bold", "text": ["Hello ", { "type": "italic", "text": "World" }] },
            " ",
            { "type": "mathematical_expression", "expression": "E=mc^2", "text": "ignored" },
            { "type": "pre", "language": "ts", "text": "const x = 1;" },
            { "type": "marked", "text": "hi" },
            { "type": "superscript", "text": "2" },
            { "type": "subscript", "text": "i" },
            { "type": "unknown", "body": "fallback" }
        ]);
        assert_eq!(
            extract_rich_text_to_markdown(&rich),
            "**Hello *World*** $E=mc^2$```ts\nconst x = 1;\n```==hi==^(2)~(i)fallback"
        );
    }

    #[test]
    fn extract_quote_standard_rich_and_external() {
        let msg = json!({
            "quote": {
                "text": "  سلام 🚀  ",
                "is_manual": true,
                "position": 5,
                "entities": [
                    { "type": "bold", "offset": 5, "length": 2 }
                ]
            }
        });
        let parsed = extract_quote_from_message(&msg).expect("should parse quote");
        assert_eq!(parsed.text, "سلام 🚀");
        assert_eq!(parsed.formatted_text, "سلام **🚀**");
        assert_eq!(parsed.is_manual, Some(true));
        assert_eq!(parsed.position, Some(5));
        assert_eq!(parsed.is_rich_message, Some(false));
        assert_eq!(parsed.is_external, Some(false));

        let ext_only = json!({
            "external_reply": {
                "message_id": 99,
                "origin": {
                    "type": "user",
                    "sender_user": { "first_name": "Sara", "username": "sara_k" }
                }
            }
        });
        let ext_parsed = extract_quote_from_message(&ext_only).expect("external without quote");
        assert_eq!(ext_parsed.text, "");
        assert_eq!(ext_parsed.is_external, Some(true));
        assert_eq!(
            ext_parsed.external_origin.as_deref(),
            Some("User Sara (@sara_k)")
        );
        assert_eq!(ext_parsed.external_message_id, Some(99));
        assert_eq!(ext_parsed.is_rich_message, None);
    }
}
