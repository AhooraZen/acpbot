use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LyricsResult {
    pub plain: Option<String>,
    pub synced: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LrclibResponse {
    #[serde(rename = "plainLyrics")]
    plain_lyrics: Option<String>,
    #[serde(rename = "syncedLyrics")]
    synced_lyrics: Option<String>,
}

pub async fn fetch_lyrics(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
) -> Result<Option<LyricsResult>, Box<dyn std::error::Error + Send + Sync>> {
    let clean_title = clean_query_term(title);
    let clean_artist = clean_query_term(artist);

    if clean_title.is_empty() || clean_artist.is_empty() {
        return Ok(None);
    }

    let url = format!(
        "https://lrclib.net/api/get?track_name={}&artist_name={}",
        urlencoding_simple(&clean_title),
        urlencoding_simple(&clean_artist)
    );

    let resp = client
        .get(&url)
        .header("User-Agent", "AiChatBot/1.0 (https://github.com/)")
        .timeout(Duration::from_secs(4))
        .send()
        .await?;

    if !resp.status().is_success() {
        return Ok(None);
    }

    let data: LrclibResponse = resp.json().await?;
    let plain = data.plain_lyrics.filter(|s| !s.trim().is_empty());
    let synced = data.synced_lyrics.filter(|s| !s.trim().is_empty());

    if plain.is_none() && synced.is_none() {
        Ok(None)
    } else {
        Ok(Some(LyricsResult { plain, synced }))
    }
}

fn clean_query_term(s: &str) -> String {
    // Strip parenthetical content (e.g. "(feat. ...)", "[Official Audio]")
    let mut out = String::with_capacity(s.len());
    let mut depth = 0;
    for c in s.chars() {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' => {
                if depth > 0 {
                    depth -= 1;
                }
            }
            _ => {
                if depth == 0 {
                    out.push(c);
                }
            }
        }
    }
    out.trim().to_string()
}

fn urlencoding_simple(s: &str) -> String {
    let mut encoded = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(b as char)
            }
            b' ' => encoded.push_str("%20"),
            other => encoded.push_str(&format!("%{:02X}", other)),
        }
    }
    encoded
}
