use serde::Serialize;

/// Sentinel returned by i64 FFI functions when the expression is invalid or has no occurrence.
/// Chosen outside JS Date's valid range (`±8.64e15`) and inside `Number.isSafeInteger` (`±9.007e15`).
pub const CRON_FFI_NONE: i64 = -9_000_000_000_000_001;
/// Sentinel returned by i64 FFI functions when an exotic/DST timezone requires JS `Intl` resolution.
pub const CRON_FFI_NEEDS_DST: i64 = -9_000_000_000_000_002;

/// 2023-01-01T00:00:00Z in epoch milliseconds. Iran permanently abolished DST in Sept 2022,
/// so all Asia/Tehran timestamps >= 2023-01-01 are strictly fixed UTC+03:30 (+12,600,000 ms).
const TEHRAN_FIXED_FROM_EPOCH_MS: i64 = 1_672_531_200_000;
const TEHRAN_OFFSET_MS: i64 = 12_600_000;
const MAX_CRON_ITERATIONS: usize = 366 * 24 * 60;
const MAX_CRON_YEAR_SPAN: i32 = 28;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CronSchedule {
    pub minutes: u64,
    pub hours: u32,
    pub days_of_month: u32,
    pub months: u16,
    pub days_of_week: u8,
    pub is_dom_restricted: bool,
    pub is_dow_restricted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct WallClockComponents {
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
    pub weekday: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CronNextResult {
    Timestamp(i64),
    Invalid,
    NeedsDst,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScheduleKind {
    Cron,
    Interval,
    Once,
}

impl ScheduleKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cron => "cron",
            Self::Interval => "interval",
            Self::Once => "once",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "cron" => Some(Self::Cron),
            "interval" => Some(Self::Interval),
            "once" => Some(Self::Once),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScheduleParseOutcome {
    Resolved {
        kind: ScheduleKind,
        normalized_expr: String,
        initial_next_run: i64,
    },
    NeedsDstIso {
        year: i32,
        month: u32,
        day: u32,
        hour: u32,
        minute: u32,
        second: u32,
        normalized_expr: String,
    },
    NeedsDstCron {
        normalized_expr: String,
        raw_expr: String,
    },
    Error(String),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CronFieldsJson {
    pub minutes_low: u32,
    pub minutes_high: u32,
    pub hours: u32,
    pub days_of_month: u32,
    pub months: u16,
    pub days_of_week: u8,
    pub is_dom_restricted: bool,
    pub is_dow_restricted: bool,
    pub normalized_expr: String,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ScheduleOutcomeJson {
    Ok {
        kind: &'static str,
        #[serde(rename = "normalizedExpr")]
        normalized_expr: String,
        #[serde(rename = "initialNextRun")]
        initial_next_run: i64,
    },
    NeedsDstIso {
        year: i32,
        month: u32,
        day: u32,
        hour: u32,
        minute: u32,
        second: u32,
        #[serde(rename = "normalizedExpr")]
        normalized_expr: String,
    },
    NeedsDstCron {
        #[serde(rename = "normalizedExpr")]
        normalized_expr: String,
        #[serde(rename = "rawExpr")]
        raw_expr: String,
    },
    Error {
        error: String,
    },
}

impl From<ScheduleParseOutcome> for ScheduleOutcomeJson {
    fn from(outcome: ScheduleParseOutcome) -> Self {
        match outcome {
            ScheduleParseOutcome::Resolved {
                kind,
                normalized_expr,
                initial_next_run,
            } => Self::Ok {
                kind: kind.as_str(),
                normalized_expr,
                initial_next_run,
            },
            ScheduleParseOutcome::NeedsDstIso {
                year,
                month,
                day,
                hour,
                minute,
                second,
                normalized_expr,
            } => Self::NeedsDstIso {
                year,
                month,
                day,
                hour,
                minute,
                second,
                normalized_expr,
            },
            ScheduleParseOutcome::NeedsDstCron {
                normalized_expr,
                raw_expr,
            } => Self::NeedsDstCron {
                normalized_expr,
                raw_expr,
            },
            ScheduleParseOutcome::Error(error) => Self::Error { error },
        }
    }
}

#[inline]
#[must_use]
pub const fn is_leap_year(y: i32) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

#[inline]
#[must_use]
pub const fn days_in_month(y: i32, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(y) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
#[inline]
#[must_use]
pub const fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y as i64 - 1 } else { y as i64 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m64 = m as u64;
    let d64 = d as u64;
    let doy = (153 * (if m64 > 2 { m64 - 3 } else { m64 + 9 }) + 2) / 5 + d64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Howard Hinnant's days-to-civil algorithm (days since 1970-01-01 -> (year, month 1..=12, day 1..=31)).
#[inline]
#[must_use]
pub const fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y as i32, m, d)
}

/// Returns weekday index (`0 = Sun, 1 = Mon, ..., 6 = Sat`).
#[inline]
#[must_use]
pub const fn weekday_from_days(z: i64) -> u32 {
    (z + 4).rem_euclid(7) as u32
}

/// Resolves fixed-offset timezones directly in Rust without ICU/tzdata.
/// Returns `None` for empty strings or DST-bearing IANA zones (e.g., `America/New_York`),
/// or for `Asia/Tehran` prior to 2023-01-01.
#[must_use]
pub fn resolve_fixed_tz_offset_ms(tz: &str, is_tehran_fixed: bool) -> Option<i64> {
    if tz.is_empty() {
        return None;
    }
    if tz.eq_ignore_ascii_case("utc")
        || tz.eq_ignore_ascii_case("etc/utc")
        || tz.eq_ignore_ascii_case("gmt")
        || tz.eq_ignore_ascii_case("etc/gmt")
        || tz.eq_ignore_ascii_case("etc/gmt0")
        || tz.eq_ignore_ascii_case("etc/gmt+0")
        || tz.eq_ignore_ascii_case("etc/gmt-0")
        || tz.eq_ignore_ascii_case("z")
    {
        return Some(0);
    }
    if tz.eq_ignore_ascii_case("asia/tehran") {
        return if is_tehran_fixed {
            Some(TEHRAN_OFFSET_MS)
        } else {
            None
        };
    }

    // Explicit numeric offset `±HH:MM` accepted by Intl.DateTimeFormat
    let bytes = tz.as_bytes();
    if bytes.len() == 6 && (bytes[0] == b'+' || bytes[0] == b'-') && bytes[3] == b':' {
        let hh = parse_exact_2_digits(&bytes[1..3])?;
        let mm = parse_exact_2_digits(&bytes[4..6])?;
        if hh <= 23 && mm <= 59 {
            let sign = if bytes[0] == b'-' { -1i64 } else { 1i64 };
            let secs = i64::from(hh) * 3600 + i64::from(mm) * 60;
            return Some(sign * secs * 1000);
        }
    }

    None
}

#[inline]
fn parse_exact_2_digits(bytes: &[u8]) -> Option<u32> {
    if bytes.len() != 2 || !bytes[0].is_ascii_digit() || !bytes[1].is_ascii_digit() {
        return None;
    }
    Some(u32::from(bytes[0] - b'0') * 10 + u32::from(bytes[1] - b'0'))
}

#[inline]
fn parse_ascii_u32(s: &str) -> Option<u32> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u32>().ok()
}

#[must_use]
pub fn get_wall_clock_components_fixed(epoch_ms: i64, tz: &str) -> Option<WallClockComponents> {
    let offset_ms = resolve_fixed_tz_offset_ms(tz, epoch_ms >= TEHRAN_FIXED_FROM_EPOCH_MS)?;
    let local_ms = epoch_ms.checked_add(offset_ms)?;
    let total_secs = local_ms.div_euclid(1000);
    let days = total_secs.div_euclid(86_400);
    let sec_of_day = total_secs.rem_euclid(86_400) as u32;
    let (year, month, day) = civil_from_days(days);
    Some(WallClockComponents {
        year,
        month,
        day,
        hour: sec_of_day / 3600,
        minute: (sec_of_day % 3600) / 60,
        second: sec_of_day % 60,
        weekday: weekday_from_days(days),
    })
}

#[must_use]
pub fn wall_clock_to_epoch_fixed(
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
    tz: &str,
) -> Option<i64> {
    let offset_ms = resolve_fixed_tz_offset_ms(tz, year >= 2023)?;
    let days = days_from_civil(year, month, day);
    let total_secs = days
        .checked_mul(86_400)?
        .checked_add(i64::from(hour) * 3600 + i64::from(minute) * 60 + i64::from(second))?;
    let local_ms = total_secs.checked_mul(1000)?;
    local_ms.checked_sub(offset_ms)
}

#[must_use]
pub fn cron_nickname_expansion(expr: &str) -> Option<&'static str> {
    let trimmed = expr.trim();
    if trimmed.eq_ignore_ascii_case("@yearly") || trimmed.eq_ignore_ascii_case("@annually") {
        Some("0 0 1 1 *")
    } else if trimmed.eq_ignore_ascii_case("@monthly") {
        Some("0 0 1 * *")
    } else if trimmed.eq_ignore_ascii_case("@weekly") {
        Some("0 0 * * 0")
    } else if trimmed.eq_ignore_ascii_case("@daily") || trimmed.eq_ignore_ascii_case("@midnight") {
        Some("0 0 * * *")
    } else if trimmed.eq_ignore_ascii_case("@hourly") {
        Some("0 * * * *")
    } else {
        None
    }
}

/// Parses a single 5-field cron field into a bitmask of allowed values in `min..=max` (max <= 59).
#[must_use]
pub fn parse_field(field: &str, min: u32, max: u32) -> Option<u64> {
    if field.is_empty() || max > 63 {
        return None;
    }
    let mut mask = 0u64;
    for part in field.split(',') {
        if let Some((range_str, step_str)) = part.split_once('/') {
            if step_str.is_empty() || !step_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            if step_str.bytes().all(|b| b == b'0') {
                return None;
            }
            let step = step_str.parse::<u64>().unwrap_or(u64::MAX);
            if step == 0 {
                return None;
            }
            let (start, end) = if range_str == "*" {
                (min, max)
            } else if let Some((rs, re)) = range_str.split_once('-') {
                let r_start = parse_ascii_u32(rs)?;
                let r_end = parse_ascii_u32(re)?;
                if r_start < min || r_end > max || r_start > r_end {
                    return None;
                }
                (r_start, r_end)
            } else {
                let parsed = parse_ascii_u32(range_str)?;
                if parsed < min || parsed > max {
                    return None;
                }
                // Matches TS behavior: single value + step iterates from `parsed` up to `max`.
                (parsed, max)
            };

            let mut i = u64::from(start);
            let end_u64 = u64::from(end);
            while i <= end_u64 {
                if i >= u64::from(min) && i <= u64::from(max) {
                    mask |= 1u64 << i;
                }
                i = i.saturating_add(step);
            }
            continue;
        }

        if part == "*" {
            for i in min..=max {
                mask |= 1u64 << i;
            }
            continue;
        }

        if let Some((start_str, end_str)) = part.split_once('-') {
            let start = parse_ascii_u32(start_str)?;
            let end = parse_ascii_u32(end_str)?;
            if start < min || end > max || start > end {
                return None;
            }
            for i in start..=end {
                mask |= 1u64 << i;
            }
            continue;
        }

        let val = parse_ascii_u32(part)?;
        if val < min || val > max {
            return None;
        }
        mask |= 1u64 << val;
    }

    if mask == 0 {
        None
    } else {
        Some(mask)
    }
}

#[must_use]
pub fn parse_cron_schedule(cron_expr: &str) -> Option<(CronSchedule, String)> {
    let trimmed = cron_expr.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = cron_nickname_expansion(trimmed).unwrap_or(trimmed);
    let mut parts = normalized.split_whitespace();
    let min_f = parts.next()?;
    let hour_f = parts.next()?;
    let dom_f = parts.next()?;
    let month_f = parts.next()?;
    let dow_f = parts.next()?;
    if parts.next().is_some() {
        return None;
    }

    let minutes = parse_field(min_f, 0, 59)?;
    let hours = parse_field(hour_f, 0, 23)? as u32;
    let days_of_month = parse_field(dom_f, 1, 31)? as u32;
    let months = parse_field(month_f, 1, 12)? as u16;
    let dow_raw = parse_field(dow_f, 0, 7)?;
    // Map Sunday 7 -> 0
    let mut days_of_week = (dow_raw & 0x7f) as u8;
    if (dow_raw & (1u64 << 7)) != 0 {
        days_of_week |= 1u8;
    }

    Some((
        CronSchedule {
            minutes,
            hours,
            days_of_month,
            months,
            days_of_week,
            is_dom_restricted: dom_f != "*",
            is_dow_restricted: dow_f != "*",
        },
        normalized.to_string(),
    ))
}

impl CronSchedule {
    #[inline]
    #[must_use]
    pub const fn matches_month(&self, month: u32) -> bool {
        (self.months & (1u16 << month)) != 0
    }

    #[inline]
    #[must_use]
    pub const fn matches_day(&self, dom: u32, dow: u32) -> bool {
        let dom_ok = (self.days_of_month & (1u32 << dom)) != 0;
        let dow_ok = (self.days_of_week & (1u8 << dow)) != 0;
        match (self.is_dom_restricted, self.is_dow_restricted) {
            (true, true) => dom_ok || dow_ok,
            (true, false) => dom_ok,
            (false, true) => dow_ok,
            (false, false) => true,
        }
    }

    #[inline]
    #[must_use]
    pub const fn matches_hour(&self, hour: u32) -> bool {
        (self.hours & (1u32 << hour)) != 0
    }

    #[inline]
    #[must_use]
    pub const fn matches_minute(&self, minute: u32) -> bool {
        (self.minutes & (1u64 << minute)) != 0
    }
}

/// Evaluates the next cron occurrence after `from_time_ms` using pure civil calendar math
/// for fixed-offset timezones (`Asia/Tehran` >= 2023, `UTC`, `GMT`, `±HH:MM`).
#[must_use]
pub fn get_next_cron_occurrence(
    cron_expr: &str,
    from_time_ms: i64,
    target_tz: &str,
) -> CronNextResult {
    let Some((schedule, _)) = parse_cron_schedule(cron_expr) else {
        return CronNextResult::Invalid;
    };
    let Some(offset_ms) =
        resolve_fixed_tz_offset_ms(target_tz, from_time_ms >= TEHRAN_FIXED_FROM_EPOCH_MS)
    else {
        return CronNextResult::NeedsDst;
    };

    let Some(start_local_ms) = from_time_ms.checked_add(offset_ms) else {
        return CronNextResult::Invalid;
    };
    let start_secs = start_local_ms.div_euclid(1000);
    let start_days = start_secs.div_euclid(86_400);
    let (start_year, _, _) = civil_from_days(start_days);
    let max_year = start_year.saturating_add(MAX_CRON_YEAR_SPAN);

    // Advance strictly past the current minute, matching JS:
    // `setUTCMinutes(getUTCMinutes() + 1)` from seconds=0, ms=0.
    let mut cur_min_epoch_s = start_secs - start_secs.rem_euclid(60) + 60;

    for _ in 0..MAX_CRON_ITERATIONS {
        let days = cur_min_epoch_s.div_euclid(86_400);
        let (year, month, day) = civil_from_days(days);
        if year > max_year {
            return CronNextResult::Invalid;
        }

        if !schedule.matches_month(month) {
            let next_month = if month == 12 { 1 } else { month + 1 };
            let next_year = if month == 12 { year + 1 } else { year };
            cur_min_epoch_s = days_from_civil(next_year, next_month, 1) * 86_400;
            continue;
        }

        let dow = weekday_from_days(days);
        if !schedule.matches_day(day, dow) {
            cur_min_epoch_s = (days + 1) * 86_400;
            continue;
        }

        let sec_of_day = cur_min_epoch_s.rem_euclid(86_400) as u32;
        let hour = sec_of_day / 3600;
        if !schedule.matches_hour(hour) {
            cur_min_epoch_s = days * 86_400 + i64::from(hour + 1) * 3600;
            continue;
        }

        let minute = (sec_of_day % 3600) / 60;
        if !schedule.matches_minute(minute) {
            cur_min_epoch_s += 60;
            continue;
        }

        let candidate_epoch_ms = cur_min_epoch_s * 1000 - offset_ms;
        if candidate_epoch_ms > from_time_ms {
            return CronNextResult::Timestamp(candidate_epoch_ms);
        }
        cur_min_epoch_s += 60;
    }

    CronNextResult::Invalid
}

#[inline]
fn strip_prefix_word_ci<'a>(s: &'a str, word: &str) -> Option<&'a str> {
    if s.len() <= word.len() {
        return None;
    }
    let prefix = s.get(..word.len())?;
    if !prefix.eq_ignore_ascii_case(word) {
        return None;
    }
    let rest = &s[word.len()..];
    let first = rest.chars().next()?;
    if !first.is_whitespace() {
        return None;
    }
    Some(rest.trim_start())
}

#[inline]
fn match_duration_unit_multiplier_ms(unit: &str) -> Option<i64> {
    if unit.eq_ignore_ascii_case("s")
        || unit.eq_ignore_ascii_case("sec")
        || unit.eq_ignore_ascii_case("secs")
        || unit.eq_ignore_ascii_case("second")
        || unit.eq_ignore_ascii_case("seconds")
    {
        Some(1_000)
    } else if unit.eq_ignore_ascii_case("m")
        || unit.eq_ignore_ascii_case("min")
        || unit.eq_ignore_ascii_case("mins")
        || unit.eq_ignore_ascii_case("minute")
        || unit.eq_ignore_ascii_case("minutes")
    {
        Some(60_000)
    } else if unit.eq_ignore_ascii_case("h")
        || unit.eq_ignore_ascii_case("hr")
        || unit.eq_ignore_ascii_case("hrs")
        || unit.eq_ignore_ascii_case("hour")
        || unit.eq_ignore_ascii_case("hours")
    {
        Some(3_600_000)
    } else if unit.eq_ignore_ascii_case("d")
        || unit.eq_ignore_ascii_case("day")
        || unit.eq_ignore_ascii_case("days")
    {
        Some(86_400_000)
    } else if unit.eq_ignore_ascii_case("w")
        || unit.eq_ignore_ascii_case("week")
        || unit.eq_ignore_ascii_case("weeks")
    {
        Some(7 * 86_400_000)
    } else {
        None
    }
}

/// Parses human durations like `30s`, `15m`, `2h`, `1d`, `1w`, `every 2h`, `in 45m`.
#[must_use]
pub fn parse_duration_ms(input: &str) -> Option<i64> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let body = strip_prefix_word_ci(trimmed, "every")
        .or_else(|| strip_prefix_word_ci(trimmed, "in"))
        .unwrap_or(trimmed);

    parse_bare_duration_ms(body)
}

fn parse_bare_duration_ms(body: &str) -> Option<i64> {
    let digit_end = body
        .bytes()
        .position(|b| !b.is_ascii_digit())
        .unwrap_or(body.len());
    if digit_end == 0 {
        return None;
    }
    let val = body[..digit_end].parse::<i64>().ok()?;
    if val <= 0 {
        return None;
    }
    let unit = body[digit_end..].trim_start();
    let mult = match_duration_unit_multiplier_ms(unit)?;
    val.checked_mul(mult)
}

#[derive(Debug)]
struct ParsedIsoParts {
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
    millis: u32,
    has_tz: bool,
    tz_offset_ms: Option<i64>,
}

/// Matches JS regex:
/// `/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i`
fn match_iso_timestamp(trimmed: &str) -> Option<ParsedIsoParts> {
    let bytes = trimmed.as_bytes();
    if bytes.len() < 16 {
        return None;
    }
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year = parse_ascii_u32(trimmed.get(0..4)?)? as i32;
    let month = parse_ascii_u32(trimmed.get(5..7)?)?;
    let day = parse_ascii_u32(trimmed.get(8..10)?)?;

    // `[T\s]` (case-insensitive T or single whitespace char)
    let rest_after_date = trimmed.get(10..)?;
    let sep_char = rest_after_date.chars().next()?;
    if !(sep_char == 'T' || sep_char == 't' || sep_char.is_whitespace()) {
        return None;
    }
    let mut rest = &rest_after_date[sep_char.len_utf8()..];
    if rest.len() < 5 || rest.as_bytes()[2] != b':' {
        return None;
    }
    let hour = parse_ascii_u32(rest.get(0..2)?)?;
    let minute = parse_ascii_u32(rest.get(3..5)?)?;
    rest = &rest[5..];

    let second = if rest.starts_with(':') {
        if rest.len() < 3 {
            return None;
        }
        let s = parse_ascii_u32(rest.get(1..3)?)?;
        rest = &rest[3..];
        s
    } else {
        0
    };

    let millis = if rest.starts_with('.') {
        let after_dot = &rest[1..];
        let frac_len = after_dot
            .bytes()
            .position(|b| !b.is_ascii_digit())
            .unwrap_or(after_dot.len());
        if frac_len == 0 {
            return None;
        }
        let frac = &after_dot.as_bytes()[..frac_len];
        let d0 = u32::from(frac[0] - b'0');
        let d1 = frac.get(1).map_or(0, |b| u32::from(b - b'0'));
        let d2 = frac.get(2).map_or(0, |b| u32::from(b - b'0'));
        rest = &after_dot[frac_len..];
        d0 * 100 + d1 * 10 + d2
    } else {
        0
    };

    let (has_tz, tz_offset_ms) = if rest.is_empty() {
        (false, None)
    } else if rest.eq_ignore_ascii_case("z") {
        (true, Some(0))
    } else {
        let rb = rest.as_bytes();
        if (rb[0] == b'+' || rb[0] == b'-') && (rb.len() == 5 || (rb.len() == 6 && rb[3] == b':')) {
            let hh = parse_exact_2_digits(&rb[1..3])?;
            let mm_start = if rb.len() == 6 { 4 } else { 3 };
            let mm = parse_exact_2_digits(&rb[mm_start..mm_start + 2])?;
            if hh <= 23 && mm <= 59 {
                let sign = if rb[0] == b'-' { -1i64 } else { 1i64 };
                let off = sign * (i64::from(hh) * 3600 + i64::from(mm) * 60) * 1000;
                (true, Some(off))
            } else {
                // Syntax matched regex, but offset hours/mins invalid -> Date.parse returns NaN -> future error
                (true, None)
            }
        } else {
            return None;
        }
    };

    Some(ParsedIsoParts {
        year,
        month,
        day,
        hour,
        minute,
        second,
        millis,
        has_tz,
        tz_offset_ms,
    })
}

#[must_use]
pub fn parse_schedule_descriptor(
    schedule: &str,
    now_ms: i64,
    target_tz: &str,
) -> ScheduleParseOutcome {
    let trimmed = schedule.trim();
    if trimmed.is_empty() {
        return ScheduleParseOutcome::Error("Schedule descriptor cannot be empty".to_string());
    }

    // 1. Relative one-shot delay: 'in 30m', 'in 2h'
    if let Some(rest) = strip_prefix_word_ci(trimmed, "in") {
        if let Some(dur_ms) = parse_bare_duration_ms(rest) {
            if let Some(next_run) = now_ms.checked_add(dur_ms) {
                return ScheduleParseOutcome::Resolved {
                    kind: ScheduleKind::Once,
                    normalized_expr: trimmed.to_lowercase(),
                    initial_next_run: next_run,
                };
            }
        }
    }

    // 2. ISO timestamp one-shot: '2026-10-25T08:00:00'
    if let Some(iso) = match_iso_timestamp(trimmed) {
        if iso.month < 1
            || iso.month > 12
            || iso.day < 1
            || iso.day > days_in_month(iso.year, iso.month)
            || iso.hour > 23
            || iso.minute > 59
            || iso.second > 59
        {
            return ScheduleParseOutcome::Error(format!(
                "Invalid calendar date in schedule: \"{trimmed}\""
            ));
        }

        if iso.has_tz {
            let Some(offset_ms) = iso.tz_offset_ms else {
                return ScheduleParseOutcome::Error(format!(
                    "Scheduled time must be in the future: \"{trimmed}\""
                ));
            };
            let days = days_from_civil(iso.year, iso.month, iso.day);
            let utc_secs = days * 86_400
                + i64::from(iso.hour) * 3600
                + i64::from(iso.minute) * 60
                + i64::from(iso.second);
            let epoch = utc_secs * 1000 + i64::from(iso.millis) - offset_ms;
            if epoch <= now_ms {
                return ScheduleParseOutcome::Error(format!(
                    "Scheduled time must be in the future: \"{trimmed}\""
                ));
            }
            return ScheduleParseOutcome::Resolved {
                kind: ScheduleKind::Once,
                normalized_expr: trimmed.to_string(),
                initial_next_run: epoch,
            };
        }

        let Some(epoch) = wall_clock_to_epoch_fixed(
            iso.year, iso.month, iso.day, iso.hour, iso.minute, iso.second, target_tz,
        ) else {
            return ScheduleParseOutcome::NeedsDstIso {
                year: iso.year,
                month: iso.month,
                day: iso.day,
                hour: iso.hour,
                minute: iso.minute,
                second: iso.second,
                normalized_expr: trimmed.to_string(),
            };
        };

        if epoch <= now_ms {
            return ScheduleParseOutcome::Error(format!(
                "Scheduled time must be in the future: \"{trimmed}\""
            ));
        }
        return ScheduleParseOutcome::Resolved {
            kind: ScheduleKind::Once,
            normalized_expr: trimmed.to_string(),
            initial_next_run: epoch,
        };
    }

    // 3. Natural recurring interval: 'every 2h', '30m', 'every 1d'
    let interval_body = strip_prefix_word_ci(trimmed, "every").unwrap_or(trimmed);
    if let Some(dur_ms) = parse_bare_duration_ms(interval_body) {
        if let Some(next_run) = now_ms.checked_add(dur_ms) {
            let lower = trimmed.to_lowercase();
            let normalized_expr = if lower.starts_with("every ") {
                lower
            } else {
                format!("every {}", interval_body.trim().to_lowercase())
            };
            return ScheduleParseOutcome::Resolved {
                kind: ScheduleKind::Interval,
                normalized_expr,
                initial_next_run: next_run,
            };
        }
    }

    // 4. Standard 5-field cron or nickname: '0 8 * * *', '@daily', '@hourly'
    if let Some((_, expanded)) = parse_cron_schedule(trimmed) {
        let normalized_expr = if cron_nickname_expansion(trimmed).is_some() {
            expanded
        } else {
            trimmed.to_string()
        };
        match get_next_cron_occurrence(trimmed, now_ms, target_tz) {
            CronNextResult::Timestamp(cron_next) => {
                return ScheduleParseOutcome::Resolved {
                    kind: ScheduleKind::Cron,
                    normalized_expr,
                    initial_next_run: cron_next,
                };
            }
            CronNextResult::NeedsDst => {
                return ScheduleParseOutcome::NeedsDstCron {
                    normalized_expr,
                    raw_expr: trimmed.to_string(),
                };
            }
            CronNextResult::Invalid => {}
        }
    }

    ScheduleParseOutcome::Error(format!("Invalid schedule expression: \"{schedule}\""))
}

#[must_use]
pub fn compute_next_run(
    kind: ScheduleKind,
    expr: &str,
    from_time_ms: i64,
    target_tz: &str,
) -> CronNextResult {
    match kind {
        ScheduleKind::Once => CronNextResult::Invalid,
        ScheduleKind::Interval => {
            let trimmed = expr.trim_start();
            let clean = strip_prefix_word_ci(trimmed, "every").unwrap_or(expr);
            match parse_duration_ms(clean).and_then(|d| from_time_ms.checked_add(d)) {
                Some(ts) => CronNextResult::Timestamp(ts),
                None => CronNextResult::Invalid,
            }
        }
        ScheduleKind::Cron => get_next_cron_occurrence(expr, from_time_ms, target_tz),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_duration_ms() {
        assert_eq!(parse_duration_ms("30s"), Some(30_000));
        assert_eq!(parse_duration_ms("15m"), Some(15 * 60_000));
        assert_eq!(parse_duration_ms("2h"), Some(2 * 3_600_000));
        assert_eq!(parse_duration_ms("1d"), Some(86_400_000));
        assert_eq!(parse_duration_ms("1w"), Some(7 * 86_400_000));
        assert_eq!(parse_duration_ms("every 2h"), Some(7_200_000));
        assert_eq!(parse_duration_ms("in 45m"), Some(45 * 60_000));
        assert_eq!(parse_duration_ms("  IN\t 10 seconds "), Some(10_000));
        assert_eq!(parse_duration_ms("0s"), None);
        assert_eq!(parse_duration_ms("invalid"), None);
        assert_eq!(parse_duration_ms("every2h"), None);
    }

    #[test]
    fn test_parse_field_edge_cases() {
        assert_eq!(
            parse_field("*/15", 0, 59),
            Some((1 << 0) | (1 << 15) | (1 << 30) | (1 << 45))
        );
        assert_eq!(
            parse_field("5/20", 0, 59),
            Some((1 << 5) | (1 << 25) | (1 << 45))
        );
        assert_eq!(
            parse_field("1-3,5", 1, 7),
            Some((1 << 1) | (1 << 2) | (1 << 3) | (1 << 5))
        );
        assert_eq!(parse_field("*/0", 0, 59), None);
        assert_eq!(parse_field("60", 0, 59), None);
        assert_eq!(parse_field("MON-FRI", 0, 7), None);
        assert_eq!(parse_field("", 0, 59), None);
    }

    #[test]
    fn test_civil_calendar_roundtrip() {
        let d = days_from_civil(2024, 2, 29);
        assert_eq!(civil_from_days(d), (2024, 2, 29));
        assert_eq!(weekday_from_days(d), 4); // 2024-02-29 was Thursday
        assert!(is_leap_year(2024));
        assert!(!is_leap_year(2100));
        assert!(is_leap_year(2000));
    }

    #[test]
    fn test_wall_clock_tehran_and_utc() {
        let epoch = wall_clock_to_epoch_fixed(2026, 10, 25, 8, 0, 0, "Asia/Tehran").unwrap();
        let back = get_wall_clock_components_fixed(epoch, "Asia/Tehran").unwrap();
        assert_eq!(
            back,
            WallClockComponents {
                year: 2026,
                month: 10,
                day: 25,
                hour: 8,
                minute: 0,
                second: 0,
                weekday: 0,
            }
        );
        // 08:00 Tehran == 04:30 UTC
        let utc = get_wall_clock_components_fixed(epoch, "UTC").unwrap();
        assert_eq!((utc.hour, utc.minute), (4, 30));
    }

    #[test]
    fn test_cron_occurrence_and_feb_29() {
        // 2026-10-07T10:00:00Z = 1791367200000
        let base_utc = wall_clock_to_epoch_fixed(2026, 10, 7, 10, 0, 0, "UTC").unwrap();
        assert_eq!(
            get_next_cron_occurrence("*/5 * * * *", base_utc, "UTC"),
            CronNextResult::Timestamp(
                wall_clock_to_epoch_fixed(2026, 10, 7, 10, 5, 0, "UTC").unwrap()
            )
        );
        assert_eq!(
            get_next_cron_occurrence("@hourly", base_utc, "UTC"),
            CronNextResult::Timestamp(
                wall_clock_to_epoch_fixed(2026, 10, 7, 11, 0, 0, "UTC").unwrap()
            )
        );

        // Leap year Feb 29 jump from 2024-03-01 to 2028-02-29
        let after_2024 = wall_clock_to_epoch_fixed(2024, 3, 1, 0, 0, 0, "UTC").unwrap();
        assert_eq!(
            get_next_cron_occurrence("0 0 29 2 *", after_2024, "UTC"),
            CronNextResult::Timestamp(
                wall_clock_to_epoch_fixed(2028, 2, 29, 0, 0, 0, "UTC").unwrap()
            )
        );

        // Impossible Feb 31 -> Invalid
        assert_eq!(
            get_next_cron_occurrence("0 0 31 2 *", after_2024, "UTC"),
            CronNextResult::Invalid
        );

        // DST zone -> NeedsDst
        assert_eq!(
            get_next_cron_occurrence("0 8 * * *", base_utc, "America/New_York"),
            CronNextResult::NeedsDst
        );
    }

    #[test]
    fn test_parse_schedule_descriptor_and_compute_next() {
        let now = 1_792_900_000_000;
        assert_eq!(
            parse_schedule_descriptor("every 2h", now, "Asia/Tehran"),
            ScheduleParseOutcome::Resolved {
                kind: ScheduleKind::Interval,
                normalized_expr: "every 2h".to_string(),
                initial_next_run: now + 7_200_000,
            }
        );
        assert_eq!(
            parse_schedule_descriptor("in 30m", now, "Asia/Tehran"),
            ScheduleParseOutcome::Resolved {
                kind: ScheduleKind::Once,
                normalized_expr: "in 30m".to_string(),
                initial_next_run: now + 1_800_000,
            }
        );
        assert_eq!(
            compute_next_run(ScheduleKind::Once, "in 30m", now, "Asia/Tehran"),
            CronNextResult::Invalid
        );
        assert_eq!(
            compute_next_run(ScheduleKind::Interval, "every 30m", now, "Asia/Tehran"),
            CronNextResult::Timestamp(now + 1_800_000)
        );
    }
}
