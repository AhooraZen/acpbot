use base64::prelude::*;
use cipher::{BlockDecryptMut, KeyInit};
use des::Des;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use std::time::Duration;

static SHARED_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

pub fn shared_http_client() -> &'static reqwest::Client {
    SHARED_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(4))
            .pool_max_idle_per_host(4)
            .tcp_nodelay(true)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SongInfo {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub year: Option<String>,
    pub duration: Option<u32>,
    pub image: Option<String>,
    pub media_url: Option<String>,
    pub quality: String,
    pub language: Option<String>,
    pub subtitle: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SaavnSearchResponse {
    results: Option<Vec<SaavnSongItem>>,
}

#[derive(Debug, Deserialize)]
struct SaavnSongItem {
    id: Option<String>,
    song: Option<String>,
    title: Option<String>,
    singers: Option<String>,
    primary_artists: Option<String>,
    language: Option<String>,
    subtitle: Option<String>,
    year: Option<String>,
    image: Option<String>,
    more_info: Option<SaavnMoreInfo>,
}

#[derive(Debug, Deserialize)]
struct SaavnArtistEntry {
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SaavnArtistMap {
    primary_artists: Option<Vec<SaavnArtistEntry>>,
}

#[derive(Debug, Deserialize)]
struct SaavnMoreInfo {
    album: Option<String>,
    duration: Option<serde_json::Value>,
    encrypted_media_url: Option<String>,
    #[serde(rename = "artistMap")]
    artist_map: Option<SaavnArtistMap>,
}

fn unescape_html(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    s.replace("&quot;", "\"")
        .replace("&amp;", "&")
        .replace("&#039;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

fn upgrade_image_url(url: &str) -> String {
    url.replace("150x150", "500x500")
        .replace("50x50", "500x500")
}

pub fn decrypt_media_url(encrypted: &str) -> Option<String> {
    let raw = BASE64_STANDARD.decode(encrypted.trim()).ok()?;
    if raw.is_empty() || raw.len() % 8 != 0 {
        return None;
    }

    let mut cipher = Des::new_from_slice(b"38346591").ok()?;
    let mut decrypted = raw;
    let (chunks, _) = decrypted.as_chunks_mut::<8>();
    for chunk in chunks {
        cipher.decrypt_block_mut(cipher::generic_array::GenericArray::from_mut_slice(chunk));
    }

    if let Some(&pad_len) = decrypted.last() {
        let pad = pad_len as usize;
        if pad > 0
            && pad <= 8
            && decrypted.len() >= pad
            && decrypted[decrypted.len() - pad..]
                .iter()
                .all(|&b| b == pad_len)
        {
            decrypted.truncate(decrypted.len() - pad);
        }
    }

    let url_str = String::from_utf8(decrypted).ok()?;
    let high_quality = if url_str.contains("_96.mp4") {
        url_str.replace("_96.mp4", "_320.mp4")
    } else if url_str.contains("_160.mp4") {
        url_str.replace("_160.mp4", "_320.mp4")
    } else {
        url_str
    };

    Some(high_quality)
}

pub async fn search_jiosaavn(
    client: &reqwest::Client,
    query: &str,
    limit: usize,
) -> Result<Vec<SongInfo>, Box<dyn std::error::Error + Send + Sync>> {
    let encoded_query = urlencoding_simple(query);
    let url = format!(
        "https://www.jiosaavn.com/api.php?__call=search.getResults&_format=json&_marker=0&api_version=4&ctx=web6dot0&q={}&n={}",
        encoded_query, limit
    );

    let resp = client
        .get(&url)
        .header(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        )
        .send()
        .await?;

    let text = resp.text().await?;
    let parsed: SaavnSearchResponse = match serde_json::from_str(&text) {
        Ok(data) => data,
        Err(_) => {
            let start = text.find('{');
            let end = text.rfind('}');
            if let (Some(s), Some(e)) = (start, end) {
                if s < e {
                    serde_json::from_str(&text[s..=e])?
                } else {
                    return Ok(Vec::new());
                }
            } else {
                return Ok(Vec::new());
            }
        }
    };

    let items = parsed.results.unwrap_or_default();
    let mut songs = Vec::with_capacity(items.len());

    for item in items {
        let id = match item.id {
            Some(id) if !id.is_empty() => id,
            _ => continue,
        };

        let raw_title = item.song.or(item.title).unwrap_or_default();
        let title = unescape_html(&raw_title);

        let mut raw_artist = item.primary_artists.or(item.singers).unwrap_or_default();
        if raw_artist.trim().is_empty() {
            if let Some(am) = item.more_info.as_ref().and_then(|m| m.artist_map.as_ref()) {
                if let Some(pa) = &am.primary_artists {
                    let names: Vec<String> = pa.iter().filter_map(|a| a.name.clone()).collect();
                    if !names.is_empty() {
                        raw_artist = names.join(", ");
                    }
                }
            }
        }
        let artist = unescape_html(&raw_artist);

        let album = item
            .more_info
            .as_ref()
            .and_then(|m| m.album.as_ref())
            .map(|a| unescape_html(a))
            .unwrap_or_default();

        let duration = item.more_info.as_ref().and_then(|m| match &m.duration {
            Some(serde_json::Value::Number(n)) => n.as_u64().map(|v| v as u32),
            Some(serde_json::Value::String(s)) => s.parse::<u32>().ok(),
            _ => None,
        });

        let image = item.image.map(|img| upgrade_image_url(&img));

        let encrypted_url = item
            .more_info
            .as_ref()
            .and_then(|m| m.encrypted_media_url.as_ref());
        let media_url = encrypted_url.and_then(|enc| decrypt_media_url(enc));

        let language = item.language.map(|l| unescape_html(&l));
        let subtitle = item.subtitle.map(|s| unescape_html(&s));

        songs.push(SongInfo {
            id,
            title,
            artist,
            album,
            year: item.year,
            duration,
            image,
            media_url,
            quality: "320kbps".to_string(),
            language,
            subtitle,
        });
    }

    Ok(songs)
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

#[cfg(test)]
mod tests {
    use super::*;
    use cipher::BlockEncryptMut;

    #[test]
    fn test_decrypt_media_url() {
        let plain = b"https://aac.saavncdn.com/123/sample_96.mp4";
        let pad_len = 8 - (plain.len() % 8);
        let mut padded = plain.to_vec();
        padded.resize(plain.len() + pad_len, pad_len as u8);

        let mut cipher = Des::new_from_slice(b"38346591").unwrap();
        let (chunks, _) = padded.as_chunks_mut::<8>();
        for chunk in chunks {
            cipher.encrypt_block_mut(cipher::generic_array::GenericArray::from_mut_slice(chunk));
        }

        let encrypted = BASE64_STANDARD.encode(&padded);
        let decrypted = decrypt_media_url(&encrypted).unwrap();
        assert_eq!(decrypted, "https://aac.saavncdn.com/123/sample_320.mp4");
    }
}
