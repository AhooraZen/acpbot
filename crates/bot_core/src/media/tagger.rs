use id3::TagLike;
use std::fs;
use std::path::Path;

#[derive(Debug)]
pub enum TagError {
    Io(std::io::Error),
    Id3(id3::Error),
    Mp4(mp4ameta::Error),
    UnsupportedFormat(String),
}

impl std::fmt::Display for TagError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TagError::Io(e) => write!(f, "IO error: {e}"),
            TagError::Id3(e) => write!(f, "ID3 error: {e}"),
            TagError::Mp4(e) => write!(f, "MP4 metadata error: {e}"),
            TagError::UnsupportedFormat(msg) => write!(f, "Unsupported audio format: {msg}"),
        }
    }
}

impl std::error::Error for TagError {}

impl From<std::io::Error> for TagError {
    fn from(e: std::io::Error) -> Self {
        TagError::Io(e)
    }
}

impl From<id3::Error> for TagError {
    fn from(e: id3::Error) -> Self {
        TagError::Id3(e)
    }
}

impl From<mp4ameta::Error> for TagError {
    fn from(e: mp4ameta::Error) -> Self {
        TagError::Mp4(e)
    }
}

pub fn tag_audio(
    file_path: &Path,
    title: &str,
    artist: &str,
    album: Option<&str>,
    year: Option<&str>,
    cover_path: Option<&Path>,
    lyrics: Option<&str>,
) -> Result<(), TagError> {
    let mut header = [0u8; 16];
    let read_bytes = {
        use std::io::Read;
        let mut f = fs::File::open(file_path)?;
        f.read(&mut header)?
    };
    let is_mp4_container = read_bytes >= 8 && header[4..8] == *b"ftyp";
    let is_ogg = read_bytes >= 4 && header[0..4] == *b"OggS";
    let is_flac = read_bytes >= 4 && header[0..4] == *b"fLaC";
    let is_riff = read_bytes >= 4 && header[0..4] == *b"RIFF";
    let is_known_unsupported = is_ogg || is_flac || is_riff;
    let is_mp3_magic = (read_bytes >= 3 && header[0..3] == *b"ID3")
        || (read_bytes >= 2 && header[0] == 0xFF && (header[1] & 0xE0) == 0xE0);

    let ext = file_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    let res = if is_known_unsupported {
        Err(TagError::UnsupportedFormat(format!(
            "container not supported for in-place tagging (ext='{ext}')"
        )))
    } else if is_mp4_container || ext == "m4a" || ext == "mp4" {
        tag_m4a(file_path, title, artist, album, year, cover_path, lyrics)
    } else if is_mp3_magic || ext == "mp3" {
        tag_mp3(file_path, title, artist, album, year, cover_path, lyrics)
    } else {
        Err(TagError::UnsupportedFormat(format!(
            "unrecognized audio container (ext='{ext}')"
        )))
    };

    let _ = crate::reclaimer::evict_file_page_cache(file_path);
    if let Some(cp) = cover_path {
        let _ = crate::reclaimer::evict_file_page_cache(cp);
    }
    let _ = crate::reclaimer::run_malloc_trim();

    res
}

fn tag_mp3(
    file_path: &Path,
    title: &str,
    artist: &str,
    album: Option<&str>,
    year: Option<&str>,
    cover_path: Option<&Path>,
    lyrics: Option<&str>,
) -> Result<(), TagError> {
    let mut tag = id3::Tag::read_from_path(file_path).unwrap_or_default();

    tag.set_title(title);
    tag.set_artist(artist);

    if let Some(alb) = album {
        tag.set_album(alb);
    }
    if let Some(y) = year {
        if let Ok(y_num) = y.trim().parse::<i32>() {
            tag.set_year(y_num);
        }
    }

    if let Some(lyr) = lyrics {
        if !lyr.trim().is_empty() {
            tag.add_frame(id3::frame::Lyrics {
                lang: "eng".to_string(),
                description: String::new(),
                text: lyr.to_string(),
            });
        }
    }

    if let Some(cp) = cover_path {
        if cp.exists() {
            let data = fs::read(cp)?;
            let mime = if cp
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("png"))
                .unwrap_or(false)
            {
                "image/png"
            } else {
                "image/jpeg"
            };
            tag.add_frame(id3::frame::Picture {
                mime_type: mime.to_string(),
                picture_type: id3::frame::PictureType::CoverFront,
                description: String::new(),
                data,
            });
        }
    }

    tag.write_to_path(file_path, id3::Version::Id3v24)?;
    Ok(())
}

fn tag_m4a(
    file_path: &Path,
    title: &str,
    artist: &str,
    album: Option<&str>,
    year: Option<&str>,
    cover_path: Option<&Path>,
    lyrics: Option<&str>,
) -> Result<(), TagError> {
    let mut tag = mp4ameta::Tag::read_from_path(file_path).unwrap_or_default();

    tag.set_title(title);
    tag.set_artist(artist);

    if let Some(alb) = album {
        tag.set_album(alb);
    }
    if let Some(y) = year {
        tag.set_year(y);
    }

    if let Some(lyr) = lyrics {
        if !lyr.trim().is_empty() {
            tag.set_lyrics(lyr);
        }
    }

    if let Some(cp) = cover_path {
        if cp.exists() {
            let data = fs::read(cp)?;
            let is_png = cp
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("png"))
                .unwrap_or(false);
            if is_png {
                tag.set_artwork(mp4ameta::Img::png(data));
            } else {
                tag.set_artwork(mp4ameta::Img::jpeg(data));
            }
        }
    }

    tag.write_to_path(file_path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tag_audio_rejects_ogg_without_modifying_file() {
        let tmp =
            std::env::temp_dir().join(format!("bot_core_tagger_test_{}.ogg", std::process::id()));
        let orig = b"OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00OpusHead".to_vec();
        fs::write(&tmp, &orig).unwrap();

        let err = tag_audio(&tmp, "Title", "Artist", None, None, None, None);
        assert!(matches!(err, Err(TagError::UnsupportedFormat(_))));
        assert_eq!(
            fs::read(&tmp).unwrap(),
            orig,
            "OGG file must not be corrupted"
        );
        let _ = fs::remove_file(&tmp);
    }
}
