use icu_normalizer::DecomposingNormalizerBorrowed;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::LazyLock;

macro_rules! lazy_re {
    ($name:ident, $pat:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pat).expect("valid regex"));
    };
}

static VARIANT_PATTERNS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    [
        ("cover", r"(?i)(?:[(\[]\s*(?:[\w\s]*\s)?cover(?:\s+[^)\]]*)?[)\]]|\b(?:piano|guitar|acoustic|vocal|drum|violin|cello|flute|sax|band|english|persian|female|male|solo|metal|rock|jazz|pop|orchestral|lofi|slowed)\s+cover\b|\bcover\s+(?:by|version)\b|\bcovered\s+by\b|-\s*cover\b|کاور)"),
        ("karaoke", r"(?i)\bkaraoke\b|کارائوکه"),
        ("instrumental", r"(?i)\binstrumental\b|\bbacking\s+track\b|بی[\s\u200c]*کلام"),
        ("remix", r"(?i)\b(?:remix|rework|bootleg|mashup|megamix|club\s+mix|dj\s+mix)\b|ریمیکس"),
        ("slowed", r"(?i)\b(?:slowed|reverb|chopped|screwed)\b"),
        ("sped_up", r"(?i)\b(?:sped\s*up|speed\s*up|nightcore)\b"),
        ("8d", r"(?i)\b8d(?:\s+audio)?\b"),
        ("lofi", r"(?i)\blo-?fi\b"),
        ("live", r"(?i)(?:[(\[]\s*live(?:\s+(?:at|from|in|on|version|session|performance|concert))?[^)\]]*[)\]]|-\s*live\b|\blive\s+(?:at|from|in|on|performance|session|version|concert)\b|\bunplugged\b|لایو|کنسرت|\bزنده\b)"),
        ("acoustic", r"(?i)(?:[(\[]\s*acoustic[^)\]]*[)\]]|-\s*acoustic\b|\bacoustic\s+(?:version|session|live|cover)\b|آکوستیک)"),
        ("tribute", r"(?i)\b(?:tribute|made\s+famous\s+by|originally\s+performed|music\s+box|8-?bit|ringtone|parody|lullaby\s+version)\b"),
        ("non_song", r"(?i)\b(?:reaction|reacts|review|breakdown|tutorial|lesson|how\s+to\s+play|podcast|interview|teaser|trailer|shorts|1\s*hour|10\s*hours|loop)\b"),
    ]
    .into_iter()
    .map(|(m, p)| (m, Regex::new(p).expect("valid variant regex")))
    .collect()
});

lazy_re!(
    GENERIC_COVER_ARTIST_RE,
    r"(?i)\b(?:karaoke|tribute|covers|cover\s+band|backing\s+track|ringtone|lullaby|made\s+famous)\b"
);
lazy_re!(
    LONG_AUDIO_HINT_RE,
    r"(?i)\b(?:mix|dj\s+set|symphony|concert|full\s+album|hour)\b"
);
lazy_re!(
    SEARCH_NOISE_RE,
    r"(?i)\b(?:official\s+music\s+video|official\s+audio|official\s+video|lyric\s+video|official\s+lyric\s+video|hd|4k|hq|320kbps|mp3)\b"
);
lazy_re!(
    PERSIAN_SEARCH_NOISE_RE,
    r"(?:دانلود\s+آهنگ|آهنگ\s+جدید|دانلود\s+موزیک|با\s+کیفیت\s+عالی)"
);
lazy_re!(
    QUALIFIER_FEAT_BRACKET_RE,
    r"(?i)\s*[(\[](?:feat\.?|ft\.?|featuring|with)[^)\]]*[)\]]"
);
lazy_re!(
    QUALIFIER_EDITION_BRACKET_RE,
    r"(?i)\s*[(\[](?:official|visualizer|audio|video|lyric|lyrics|remastered|hd|4k|hq|extended|explicit|clean|radio\s+edit|album\s+version|mono|stereo|from\s+(?:the\s+)?(?:motion\s+picture|soundtrack|film|movie|netflix))[^)\]]*[)\]]"
);
lazy_re!(
    QUALIFIER_TRAILING_FEAT_RE,
    r"(?i)\s+(?:feat\.?|ft\.?|featuring)\s+[^(\[\-\n]+$"
);
lazy_re!(QUALIFIER_TOPIC_RE, r"(?i)\s*-\s*Topic$");
lazy_re!(DURATION_RE, r"^\d{1,2}(?::\d{2}){1,2}$");
lazy_re!(DASH_SEP_RE, r"\s+[-–—]\s+");
lazy_re!(YOUTUBE_TOPIC_RE, r"(?i)-\s*topic$");
lazy_re!(YOUTUBE_OFFICIAL_CH_RE, r"(?i)vevo|official");
lazy_re!(
    YOUTUBE_OFFICIAL_TITLE_RE,
    r"(?i)official\s*(?:audio|music\s*video|video)"
);
lazy_re!(YOUTUBE_LYRICS_TITLE_RE, r"(?i)\blyrics?\b");
lazy_re!(YOUTUBE_OFFICIAL_WORD_RE, r"(?i)official");
lazy_re!(VARIOUS_ARTISTS_RE, r"(?i)various artists");
lazy_re!(WHITESPACE_RE, r"\s+");

const ARTIST_STOPWORDS: &[&str] = &[
    "the",
    "a",
    "an",
    "and",
    "of",
    "by",
    "feat",
    "ft",
    "featuring",
    "vs",
    "x",
    "از",
    "با",
    "و",
];

#[inline]
fn fold_music_char(ch: char) -> char {
    match ch {
        'ي' | 'ى' | 'ئ' => 'ی',
        'ك' => 'ک',
        'ة' | 'ۀ' => 'ه',
        'أ' | 'إ' | 'آ' | 'ٱ' => 'ا',
        'ؤ' => 'و',
        '۰' | '٠' => '0',
        '۱' | '١' => '1',
        '۲' | '٢' => '2',
        '۳' | '٣' => '3',
        '۴' | '٤' => '4',
        '۵' | '٥' => '5',
        '۶' | '٦' => '6',
        '۷' | '٧' => '7',
        '۸' | '٨' => '8',
        '۹' | '٩' => '9',
        _ => ch,
    }
}

#[inline]
fn is_stripped_diacritic_or_bidi(ch: char) -> bool {
    matches!(ch as u32, 0x0300..=0x036F | 0x064B..=0x065F | 0x0670 | 0x06D6..=0x06ED | 0x0640 | 0x200B..=0x200F | 0x202A..=0x202E | 0xFEFF)
}

#[inline]
fn is_music_punct(ch: char) -> bool {
    matches!(
        ch,
        '[' | ']'
            | '('
            | ')'
            | '{'
            | '}'
            | '.'
            | ','
            | ':'
            | ';'
            | '!'
            | '?'
            | '-'
            | '_'
            | '\''
            | '"'
            | '/'
            | '\\'
            | '|'
            | '~'
            | '`'
            | '@'
            | '#'
            | '$'
            | '%'
            | '^'
            | '&'
            | '*'
            | '+'
            | '='
            | '–'
            | '—'
            | '•'
            | '·'
    )
}

pub fn normalize_music_text(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let nfkd = DecomposingNormalizerBorrowed::new_nfkd();
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;

    for ch in nfkd.normalize_iter(raw.chars()) {
        if is_stripped_diacritic_or_bidi(ch) {
            continue;
        }
        let mapped = fold_music_char(ch);
        if is_music_punct(mapped) || mapped.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        out.extend(mapped.to_lowercase());
        prev_space = false;
    }

    if out.ends_with(' ') {
        out.pop();
    }
    out
}

pub fn strip_music_qualifiers(raw: &str) -> String {
    let s1 = QUALIFIER_FEAT_BRACKET_RE.replace_all(raw, "");
    let s2 = QUALIFIER_EDITION_BRACKET_RE.replace_all(&s1, "");
    let s3 = QUALIFIER_TRAILING_FEAT_RE.replace_all(&s2, "");
    QUALIFIER_TOPIC_RE.replace(&s3, "").trim().to_string()
}

pub fn detect_variant_modifiers(text: &str) -> Vec<&'static str> {
    VARIANT_PATTERNS
        .iter()
        .filter(|(_, re)| !text.is_empty() && re.is_match(text))
        .map(|(tag, _)| *tag)
        .collect()
}

fn tokenize_normalized(raw: &str) -> Vec<String> {
    normalize_music_text(raw)
        .split(' ')
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn filter_artist_tokens(tokens: &[String]) -> Vec<String> {
    let filtered: Vec<String> = tokens
        .iter()
        .filter(|t| !ARTIST_STOPWORDS.contains(&t.as_str()))
        .cloned()
        .collect();
    if filtered.is_empty() {
        tokens.to_vec()
    } else {
        filtered
    }
}

pub fn parse_duration_string(raw: Option<&str>) -> Option<f64> {
    let clean = raw?.trim();
    if !DURATION_RE.is_match(clean) {
        return None;
    }
    let parts: Vec<f64> = clean
        .split(':')
        .filter_map(|p| p.parse::<u32>().ok().map(f64::from))
        .collect();
    match parts.as_slice() {
        [m, s] => Some(m * 60.0 + s),
        [h, m, s] => Some(h * 3600.0 + m * 60.0 + s),
        _ => None,
    }
}

pub fn is_duration_mismatch(expected: Option<f64>, actual: Option<f64>) -> bool {
    let (Some(exp), Some(act)) = (expected, actual) else {
        return false;
    };
    if !exp.is_finite() || exp <= 0.0 || !act.is_finite() || act <= 0.0 {
        return false;
    }
    let diff = (act - exp).abs();
    (act < exp * 0.5 && diff > 45.0) || (diff > 75.0 && diff / exp > 0.45)
}

fn edit_distance_at_most_one(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let (ac, bc): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let (la, lb) = (ac.len(), bc.len());
    if la.abs_diff(lb) > 1 {
        return false;
    }
    let (mut i, mut j, mut edits) = (0, 0, 0);
    while i < la && j < lb {
        if ac[i] == bc[j] {
            i += 1;
            j += 1;
        } else {
            edits += 1;
            if edits > 1 {
                return false;
            }
            if la >= lb {
                i += 1;
            }
            if lb >= la {
                j += 1;
            }
        }
    }
    edits + usize::from(i < la || j < lb) <= 1
}

fn token_matches(token: &str, candidates: &[String], compact: &str, allow_compact: bool) -> bool {
    let tok_chars = token.chars().count();
    let tok_first = token.chars().next();
    candidates.iter().any(|cand| {
        cand == token
            || (tok_chars >= 5
                && cand.chars().count() >= 5
                && tok_first == cand.chars().next()
                && edit_distance_at_most_one(token, cand))
    }) || (allow_compact && tok_chars >= 4 && compact.contains(token))
}

fn compute_token_coverage(
    target: &[String],
    cand: &[String],
    compact: &str,
    allow_compact: bool,
) -> (usize, f64) {
    if target.is_empty() {
        return (0, 0.0);
    }
    let mut seen = HashSet::with_capacity(target.len());
    let unique: Vec<&str> = target
        .iter()
        .filter(|t| seen.insert(t.as_str()))
        .map(String::as_str)
        .collect();
    let matched = unique
        .iter()
        .filter(|t| token_matches(t, cand, compact, allow_compact))
        .count();
    (matched, matched as f64 / unique.len() as f64)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedMusicQuery {
    pub raw: String,
    pub normalized: String,
    pub is_url: bool,
    pub artist_hint: Option<String>,
    pub title_hint: Option<String>,
    pub tokens: Vec<String>,
    pub artist_tokens: Vec<String>,
    pub title_tokens: Vec<String>,
    pub requested_modifiers: Vec<&'static str>,
    #[serde(skip)]
    requested_set: HashSet<&'static str>,
}

fn parse_music_query(query: &str) -> ParsedMusicQuery {
    let raw = query.trim().to_string();
    let head = raw
        .get(..8)
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let is_url = head.starts_with("http://") || head.starts_with("https://");
    let requested_modifiers = detect_variant_modifiers(&raw);
    let requested_set = requested_modifiers.iter().copied().collect();

    let n1 = SEARCH_NOISE_RE.replace_all(&raw, " ");
    let n2 = PERSIAN_SEARCH_NOISE_RE.replace_all(&n1, " ");
    let cleaned = WHITESPACE_RE.replace_all(&n2, " ").trim().to_string();

    let mut artist_hint = None;
    let mut title_hint = None;
    if !is_url {
        if let Some(m) = DASH_SEP_RE.find(&cleaned) {
            let l = strip_music_qualifiers(&cleaned[..m.start()]);
            let r = strip_music_qualifiers(&cleaned[m.end()..]);
            if !l.is_empty() && !r.is_empty() {
                artist_hint = Some(l);
                title_hint = Some(r);
            }
        }
    }

    let stripped_tokens = tokenize_normalized(&strip_music_qualifiers(&cleaned));
    let tokens = if stripped_tokens.is_empty() {
        tokenize_normalized(&raw)
    } else {
        stripped_tokens
    };
    let artist_tokens = artist_hint
        .as_deref()
        .map(tokenize_normalized)
        .unwrap_or_default();
    let title_tokens = title_hint
        .as_deref()
        .map(tokenize_normalized)
        .unwrap_or_default();
    let normalized = normalize_music_text(if cleaned.is_empty() { &raw } else { &cleaned });

    ParsedMusicQuery {
        raw,
        normalized,
        is_url,
        artist_hint,
        title_hint,
        tokens,
        artist_tokens,
        title_tokens,
        requested_modifiers,
        requested_set,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchScoreResult {
    pub score: f64,
    pub accepted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl MatchScoreResult {
    fn fail(score: f64, reason: impl Into<String>) -> Self {
        Self {
            score,
            accepted: false,
            reason: Some(reason.into()),
        }
    }
    fn reject(reason: impl Into<String>) -> Self {
        Self::fail(-1.0, reason)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct MetadataCandidateInput {
    pub title: String,
    pub artist: String,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub duration: Option<f64>,
    #[serde(default)]
    pub media_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct YouTubeCandidateInput {
    #[serde(default)]
    pub id: String,
    pub title: String,
    pub channel: String,
    #[serde(default)]
    pub duration: Option<f64>,
    #[serde(default)]
    pub duration_string: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MusicMetaInput {
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub duration: Option<f64>,
}

fn dedup_tokens(a: &[String], b: &[String]) -> Vec<String> {
    let mut seen = HashSet::with_capacity(a.len() + b.len());
    a.iter()
        .chain(b)
        .filter(|t| seen.insert(t.as_str()))
        .cloned()
        .collect()
}

fn bonus_requested_variants(combined: &str, requested: &HashSet<&'static str>) -> f64 {
    if requested.is_empty() {
        return 0.0;
    }
    let present: HashSet<&'static str> = detect_variant_modifiers(combined).into_iter().collect();
    requested.iter().filter(|m| present.contains(*m)).count() as f64 * 0.08
}

fn score_metadata(
    p: &ParsedMusicQuery,
    query: &str,
    c: &MetadataCandidateInput,
    min_score: f64,
) -> MatchScoreResult {
    if p.is_url || p.tokens.is_empty() {
        return MatchScoreResult::fail(0.0, "empty_or_url_query");
    }
    if let Some(dur) = c.duration.filter(|d| d.is_finite()) {
        if dur > 0.0 && dur < 30.0 {
            return MatchScoreResult::reject("too_short");
        }
        if dur > 1200.0 && !LONG_AUDIO_HINT_RE.is_match(query) {
            return MatchScoreResult::reject("too_long");
        }
    }

    let combined = format!(
        "{} {} {}",
        c.title,
        c.artist,
        c.album.as_deref().unwrap_or("")
    );
    if let Some(m) = detect_variant_modifiers(&combined)
        .into_iter()
        .find(|m| !p.requested_set.contains(m))
    {
        return MatchScoreResult::reject(format!("unwanted_variant:{m}"));
    }
    if !p.requested_set.contains("cover")
        && !p.requested_set.contains("karaoke")
        && !p.requested_set.contains("tribute")
        && GENERIC_COVER_ARTIST_RE.is_match(&c.artist)
    {
        return MatchScoreResult::reject("generic_cover_artist");
    }

    let core_title = strip_music_qualifiers(&c.title);
    let cand_title = tokenize_normalized(&core_title);
    let cand_full_title = tokenize_normalized(&c.title);
    let cand_artist = tokenize_normalized(&c.artist);
    let cand_all = dedup_tokens(&cand_full_title, &cand_artist);
    let (title_compact, artist_compact, all_compact) =
        (cand_title.join(""), cand_artist.join(""), cand_all.join(""));

    let mut score = if !p.artist_tokens.is_empty() && !p.title_tokens.is_empty() {
        let dist_art = filter_artist_tokens(&p.artist_tokens);
        let nt = compute_token_coverage(&p.title_tokens, &cand_full_title, &title_compact, true);
        let na = compute_token_coverage(&dist_art, &cand_artist, &artist_compact, true);
        let nca = compute_token_coverage(&dist_art, &cand_all, &all_compact, true);
        let normal_score = nt.1 * 0.6 + na.1.max(nca.1 * 0.85) * 0.4;

        let swap_dist = filter_artist_tokens(&p.title_tokens);
        let st = compute_token_coverage(&p.artist_tokens, &cand_full_title, &title_compact, true);
        let sa = compute_token_coverage(&swap_dist, &cand_artist, &artist_compact, true);
        let swap_score = st.1 * 0.6 + sa.1 * 0.4;

        let swapped = swap_score > normal_score;
        let title_cov = if swapped { st } else { nt };
        let artist_cov = if swapped {
            sa
        } else if na.0 > 0 {
            na
        } else {
            nca
        };
        if title_cov.0 == 0 || title_cov.1 < 0.55 {
            return MatchScoreResult::fail(title_cov.1 * 0.4, "title_mismatch");
        }
        if artist_cov.0 == 0 || artist_cov.1 < 0.45 {
            return MatchScoreResult::fail(title_cov.1 * 0.4, "artist_mismatch");
        }

        let mut s = title_cov.1 * 0.55 + artist_cov.1 * 0.35;
        let (t_hint, a_hint) = if swapped {
            (&p.artist_hint, &p.title_hint)
        } else {
            (&p.title_hint, &p.artist_hint)
        };
        if let Some(h) = t_hint.as_deref() {
            let nt_str = normalize_music_text(h);
            if !nt_str.is_empty() && normalize_music_text(&core_title) == nt_str {
                s += 0.15;
            }
        }
        if let Some(h) = a_hint.as_deref() {
            let na_str = normalize_music_text(h);
            if !na_str.is_empty() && normalize_music_text(&c.artist) == na_str {
                s += 0.1;
            }
        }
        s
    } else {
        let q_cov = compute_token_coverage(&p.tokens, &cand_all, &all_compact, true);
        let t_hit = compute_token_coverage(&p.tokens, &cand_full_title, &title_compact, true);
        let min_cov = if p.tokens.len() <= 2 { 0.99 } else { 0.65 };
        if t_hit.0 == 0 || q_cov.1 < min_cov {
            return MatchScoreResult::fail(q_cov.1 * 0.5, "low_query_coverage");
        }
        let prec = compute_token_coverage(&cand_title, &p.tokens, "", false).1;
        let mut s = q_cov.1 * 0.65 + prec * 0.25;
        if normalize_music_text(&core_title) == p.normalized {
            s += 0.15;
        }
        s
    };

    score += bonus_requested_variants(&combined, &p.requested_set);
    if VARIOUS_ARTISTS_RE.is_match(&c.artist) {
        score -= 0.08;
    }

    MatchScoreResult {
        score,
        accepted: score >= min_score,
        reason: (score < min_score).then(|| "below_threshold".into()),
    }
}

fn score_youtube(
    p: &ParsedMusicQuery,
    query: &str,
    c: &YouTubeCandidateInput,
    meta: Option<&MusicMetaInput>,
) -> MatchScoreResult {
    let cand_dur = c
        .duration
        .or_else(|| parse_duration_string(c.duration_string.as_deref()));
    if cand_dur.is_some_and(|d| d < 45.0) {
        return MatchScoreResult::reject("too_short");
    }
    if is_duration_mismatch(meta.and_then(|m| m.duration), cand_dur) {
        return MatchScoreResult::reject("duration_mismatch");
    }
    if meta.and_then(|m| m.duration).is_none()
        && cand_dur.is_some_and(|d| d > 900.0)
        && !LONG_AUDIO_HINT_RE.is_match(query)
    {
        return MatchScoreResult::reject("too_long");
    }

    let mut requested = p.requested_set.clone();
    if let Some(m) = meta {
        requested.extend(detect_variant_modifiers(&m.title));
    }
    let combined = format!("{} {}", c.title, c.channel);
    if let Some(m) = detect_variant_modifiers(&combined)
        .into_iter()
        .find(|m| !requested.contains(m))
    {
        return MatchScoreResult::reject(format!("unwanted_variant:{m}"));
    }

    let core_title = strip_music_qualifiers(&c.title);
    let cand_title = tokenize_normalized(&core_title);
    let cand_full_title = tokenize_normalized(&c.title);
    let cand_all = dedup_tokens(&cand_full_title, &tokenize_normalized(&c.channel));
    let (title_compact, all_compact) = (cand_title.join(""), cand_all.join(""));

    let owned_meta_title;
    let target_title = match meta {
        Some(m) => {
            owned_meta_title = strip_music_qualifiers(&m.title);
            Some(owned_meta_title.as_str())
        }
        None => p.title_hint.as_deref(),
    };
    let target_artist = match meta {
        Some(m) if !m.artist.is_empty() && m.artist != "Unknown Artist" => Some(m.artist.as_str()),
        _ => p.artist_hint.as_deref(),
    };

    let mut score = if let Some(t_str) = target_title.filter(|s| !s.is_empty()) {
        let t_toks = tokenize_normalized(t_str);
        let t_cov = compute_token_coverage(&t_toks, &cand_full_title, &title_compact, true);
        if !t_toks.is_empty() && (t_cov.0 == 0 || t_cov.1 < 0.55) {
            return MatchScoreResult::fail(t_cov.1 * 0.4, "title_mismatch");
        }
        let mut a_ratio = 0.5;
        if let Some(a_str) = target_artist.filter(|s| !s.is_empty()) {
            let a_toks = filter_artist_tokens(&tokenize_normalized(a_str));
            if !a_toks.is_empty() {
                let a_cov = compute_token_coverage(&a_toks, &cand_all, &all_compact, true);
                if a_cov.0 == 0 {
                    return MatchScoreResult::fail(t_cov.1 * 0.4, "artist_mismatch");
                }
                a_ratio = a_cov.1;
            }
        }
        t_cov.1 * 0.5 + a_ratio * 0.3
    } else if !p.tokens.is_empty() {
        let q_cov = compute_token_coverage(&p.tokens, &cand_all, &all_compact, true);
        let t_hit = compute_token_coverage(&p.tokens, &cand_full_title, &title_compact, true);
        let prec = compute_token_coverage(&cand_title, &p.tokens, "", false).1;
        let min_cov = if p.tokens.len() <= 2 { 0.99 } else { 0.65 };
        if t_hit.0 == 0 || q_cov.1 < min_cov {
            return MatchScoreResult::fail(q_cov.1 * 0.4, "low_query_coverage");
        }
        if p.tokens.len() == 3 && q_cov.1 < 0.99 && prec < 0.85 {
            return MatchScoreResult::fail(q_cov.1 * 0.4, "low_title_precision");
        }
        q_cov.1 * 0.65 + prec * 0.2
    } else {
        0.0
    };

    if let (Some(md), Some(cd)) = (meta.and_then(|m| m.duration), cand_dur) {
        let diff = (cd - md).abs();
        if diff <= 15.0 {
            score += 0.2;
        } else if diff <= 35.0 {
            score += 0.1;
        } else if diff > 55.0 {
            score -= 0.1;
        }
    }
    if YOUTUBE_TOPIC_RE.is_match(&c.channel) {
        score += 0.18;
    } else if YOUTUBE_OFFICIAL_CH_RE.is_match(&c.channel) {
        score += 0.1;
    }
    if YOUTUBE_OFFICIAL_TITLE_RE.is_match(&c.title) {
        score += 0.08;
    }
    if YOUTUBE_LYRICS_TITLE_RE.is_match(&c.title) && !YOUTUBE_OFFICIAL_WORD_RE.is_match(&c.title) {
        score -= 0.08;
    }
    score += bonus_requested_variants(&combined, &requested);

    MatchScoreResult {
        score,
        accepted: score >= 0.52,
        reason: (score < 0.52).then(|| "below_threshold".into()),
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum MusicMatchRequest {
    ParseQuery {
        query: String,
    },
    DetectVariants {
        text: String,
    },
    StripQualifiers {
        text: String,
    },
    ScoreMetadataBatch {
        query: String,
        #[serde(default = "default_min_meta_score")]
        min_score: f64,
        candidates: Vec<MetadataCandidateInput>,
    },
    ScoreYoutubeBatch {
        query: String,
        #[serde(default)]
        meta: Option<MusicMetaInput>,
        candidates: Vec<YouTubeCandidateInput>,
    },
    ScoreJiosaavnBatch {
        query: String,
        #[serde(default)]
        meta: Option<MusicMetaInput>,
        candidates: Vec<MetadataCandidateInput>,
    },
    VerifyExtracted {
        query: String,
        #[serde(default)]
        meta: Option<MusicMetaInput>,
        #[serde(default)]
        extracted_title: Option<String>,
        #[serde(default)]
        extracted_artist: Option<String>,
        #[serde(default)]
        extracted_duration: Option<f64>,
        #[serde(default)]
        is_direct_url_query: bool,
    },
}

fn default_min_meta_score() -> f64 {
    0.58
}

#[derive(Debug, Serialize)]
struct VerifyResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

pub fn execute_music_match_json(req_json: &str) -> Result<String, String> {
    let req: MusicMatchRequest =
        serde_json::from_str(req_json).map_err(|e| format!("Invalid music match JSON: {e}"))?;
    match req {
        MusicMatchRequest::ParseQuery { query } => {
            serde_json::to_string(&parse_music_query(&query))
        }
        MusicMatchRequest::DetectVariants { text } => {
            serde_json::to_string(&detect_variant_modifiers(&text))
        }
        MusicMatchRequest::StripQualifiers { text } => {
            serde_json::to_string(&strip_music_qualifiers(&text))
        }
        MusicMatchRequest::ScoreMetadataBatch {
            query,
            min_score,
            candidates,
        } => {
            let p = parse_music_query(&query);
            let out: Vec<_> = candidates
                .iter()
                .map(|c| score_metadata(&p, &query, c, min_score))
                .collect();
            serde_json::to_string(&out)
        }
        MusicMatchRequest::ScoreYoutubeBatch {
            query,
            meta,
            candidates,
        } => {
            let p = parse_music_query(&query);
            let out: Vec<_> = candidates
                .iter()
                .map(|c| score_youtube(&p, &query, c, meta.as_ref()))
                .collect();
            serde_json::to_string(&out)
        }
        MusicMatchRequest::ScoreJiosaavnBatch {
            query,
            meta,
            candidates,
        } => {
            let target_q = match meta.as_ref() {
                Some(m)
                    if !m.title.is_empty()
                        && !m.artist.is_empty()
                        && m.artist != "Unknown Artist" =>
                {
                    format!("{} - {}", m.artist, m.title)
                }
                _ => query,
            };
            let p = parse_music_query(&target_q);
            let exp_dur = meta.as_ref().and_then(|m| m.duration);
            let out: Vec<_> = candidates
                .iter()
                .map(|c| {
                    if c.media_url.as_deref().is_none_or(str::is_empty) {
                        return MatchScoreResult::reject("missing_media_url");
                    }
                    if c.duration.is_some_and(|d| d < 45.0) {
                        return MatchScoreResult::reject("too_short");
                    }
                    if is_duration_mismatch(exp_dur, c.duration) {
                        return MatchScoreResult::reject("duration_mismatch");
                    }
                    score_metadata(&p, &target_q, c, 0.65)
                })
                .collect();
            serde_json::to_string(&out)
        }
        MusicMatchRequest::VerifyExtracted {
            query,
            meta,
            extracted_title,
            extracted_artist,
            extracted_duration,
            is_direct_url_query,
        } => {
            let res = if extracted_duration.is_some_and(|d| d < 45.0) {
                VerifyResult {
                    ok: false,
                    reason: Some("too_short".into()),
                }
            } else if is_duration_mismatch(
                meta.as_ref().and_then(|m| m.duration),
                extracted_duration,
            ) {
                VerifyResult {
                    ok: false,
                    reason: Some("duration_mismatch".into()),
                }
            } else if is_direct_url_query {
                VerifyResult {
                    ok: true,
                    reason: None,
                }
            } else if let Some(title) = extracted_title.filter(|t| !t.is_empty()) {
                let p = parse_music_query(&query);
                let cand = YouTubeCandidateInput {
                    id: "extracted".into(),
                    title,
                    channel: extracted_artist.unwrap_or_else(|| "Unknown".into()),
                    duration: extracted_duration,
                    duration_string: None,
                };
                let check = score_youtube(&p, &query, &cand, meta.as_ref());
                VerifyResult {
                    ok: check.accepted,
                    reason: if check.accepted {
                        None
                    } else {
                        Some(check.reason.unwrap_or_else(|| "metadata_mismatch".into()))
                    },
                }
            } else {
                VerifyResult {
                    ok: true,
                    reason: None,
                }
            };
            serde_json::to_string(&res)
        }
    }
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_filters_unwanted_cover() {
        assert_eq!(normalize_music_text("Café ي ك ۱۲۳"), "cafe ی ک 123");
        assert_eq!(
            strip_music_qualifiers("Shape of You (Official Video) - Topic"),
            "Shape of You"
        );
        let p = parse_music_query("Coldplay - Yellow");
        let good = MetadataCandidateInput {
            title: "Yellow".into(),
            artist: "Coldplay".into(),
            album: None,
            duration: Some(266.0),
            media_url: None,
        };
        let cover = MetadataCandidateInput {
            title: "Yellow (Acoustic Cover)".into(),
            artist: "Random Singer".into(),
            album: None,
            duration: Some(250.0),
            media_url: None,
        };
        assert!(score_metadata(&p, "Coldplay - Yellow", &good, 0.58).accepted);
        assert!(!score_metadata(&p, "Coldplay - Yellow", &cover, 0.58).accepted);
    }
}
