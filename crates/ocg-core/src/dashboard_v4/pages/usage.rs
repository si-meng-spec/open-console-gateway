//! Read-only Key usage analytics over the v69 logical-request read model.
//!
//! Every metric is derived from `request_log_headers`: one row per logical
//! request, with attempt tokens already summed and the newest attempt's
//! outcome and duration. Time windows, hour-of-day, weekday and the DeepSeek
//! peak schedule all use Beijing time (UTC+8).
//!
//! The page needs several orthogonal cuts of the same range (per-Key totals,
//! trends, hours, weekdays and models). They are accumulated in one streaming
//! pass over the range instead of scanning the table once per cut, which keeps
//! interactive range switches fast on real log volumes.
use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    extract::{Query, State},
};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{Connection, params};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::dashboard_v3::V3ApiError;
use crate::db::Database;
use crate::state::CoreState;

const UNATTRIBUTED_KEY_ID: &str = "__ocg_unattributed__";
const UNATTRIBUTED_KEY_NAME: &str = "未归属";
const USAGE_CALENDAR_YEARS: [i32; 2] = [2025, 2026];
const BEIJING_OFFSET_SECONDS: i64 = 8 * 3600;

/// China public holidays for the covered years (State Council schedules).
/// Weekends are always low-peak regardless of make-up workdays, per the
/// DeepSeek price-window rule (Mon-Fri excluding statutory holidays).
const CN_HOLIDAY_DATES: &[(i32, u32, u32)] = &[
    // 2025
    (2025, 1, 1),
    (2025, 1, 28),
    (2025, 1, 29),
    (2025, 1, 30),
    (2025, 1, 31),
    (2025, 2, 1),
    (2025, 2, 2),
    (2025, 2, 3),
    (2025, 2, 4),
    (2025, 4, 4),
    (2025, 4, 5),
    (2025, 4, 6),
    (2025, 5, 1),
    (2025, 5, 2),
    (2025, 5, 3),
    (2025, 5, 4),
    (2025, 5, 5),
    (2025, 5, 31),
    (2025, 6, 1),
    (2025, 6, 2),
    (2025, 10, 1),
    (2025, 10, 2),
    (2025, 10, 3),
    (2025, 10, 4),
    (2025, 10, 5),
    (2025, 10, 6),
    (2025, 10, 7),
    (2025, 10, 8),
    // 2026
    (2026, 1, 1),
    (2026, 1, 2),
    (2026, 1, 3),
    (2026, 2, 15),
    (2026, 2, 16),
    (2026, 2, 17),
    (2026, 2, 18),
    (2026, 2, 19),
    (2026, 2, 20),
    (2026, 2, 21),
    (2026, 2, 22),
    (2026, 2, 23),
    (2026, 4, 4),
    (2026, 4, 5),
    (2026, 4, 6),
    (2026, 5, 1),
    (2026, 5, 2),
    (2026, 5, 3),
    (2026, 5, 4),
    (2026, 5, 5),
    (2026, 6, 19),
    (2026, 6, 20),
    (2026, 6, 21),
    (2026, 9, 25),
    (2026, 9, 26),
    (2026, 9, 27),
    (2026, 10, 1),
    (2026, 10, 2),
    (2026, 10, 3),
    (2026, 10, 4),
    (2026, 10, 5),
    (2026, 10, 6),
    (2026, 10, 7),
];

const ALL_BUCKET_CANDIDATES: &[i64] = &[
    86_400, 172_800, 259_200, 604_800, 1_209_600, 2_592_000, 5_184_000, 7_776_000, 15_552_000,
    31_536_000,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub(crate) enum UsageRange {
    #[serde(rename = "24h")]
    #[schemars(rename = "24h")]
    Hours24,
    #[serde(rename = "3d")]
    #[schemars(rename = "3d")]
    Days3,
    #[serde(rename = "7d")]
    #[schemars(rename = "7d")]
    Days7,
    #[serde(rename = "30d")]
    #[schemars(rename = "30d")]
    Days30,
    #[serde(rename = "3m")]
    #[schemars(rename = "3m")]
    Months3,
    #[serde(rename = "all")]
    #[schemars(rename = "all")]
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
#[schemars(rename_all = "lowercase")]
pub(crate) enum UsageMode {
    All,
    Single,
    Compare,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename_all = "camelCase")]
pub(crate) struct UsageSummary {
    pub tokens: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub cached_tokens: i64,
    pub requests: i64,
    pub successful_requests: i64,
    pub duration_sum_ms: i64,
    pub duration_count: i64,
    /// Distinct Beijing calendar dates with at least one logical request.
    pub active_days: i64,
    /// Tokens/requests whose logical-request timestamp is in the DeepSeek peak window.
    pub peak_tokens: i64,
    pub low_tokens: i64,
    pub peak_requests: i64,
    pub low_requests: i64,
}

impl Default for UsageSummary {
    fn default() -> Self {
        Self {
            tokens: 0,
            prompt_tokens: 0,
            completion_tokens: 0,
            cached_tokens: 0,
            requests: 0,
            successful_requests: 0,
            duration_sum_ms: 0,
            duration_count: 0,
            active_days: 0,
            peak_tokens: 0,
            low_tokens: 0,
            peak_requests: 0,
            low_requests: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename_all = "camelCase")]
pub(crate) struct UsageRangeInfo {
    pub range: UsageRange,
    pub start: String,
    pub end: String,
    pub previous_start: Option<String>,
    pub previous_end: Option<String>,
    pub bucket_seconds: i64,
    /// RFC3339 UTC start of every zero-filled trend bucket.
    pub bucket_starts: Vec<String>,
    /// Years whose statutory-holiday dates are embedded in this build.
    pub holiday_calendar_years: Vec<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename_all = "camelCase")]
pub(crate) struct UsageModelSlice {
    pub model: String,
    pub tokens: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename_all = "camelCase")]
pub(crate) struct UsageKey {
    pub id: String,
    pub name: String,
    pub summary: UsageSummary,
    /// Token totals per bucket; same length/order as range.bucketStarts.
    pub trend: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename_all = "camelCase")]
pub(crate) struct UsageKeyDetail {
    pub id: String,
    /// 24 hourly buckets in Beijing time, index 0 = 00:00-01:00.
    pub hours: Vec<i64>,
    /// Seven weekday buckets, index 0 = Monday ... 6 = Sunday (Beijing time).
    pub weekdays: Vec<i64>,
    pub models: Vec<UsageModelSlice>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename_all = "camelCase")]
pub(crate) struct UsageAggregate {
    pub hours: Vec<i64>,
    pub weekdays: Vec<i64>,
    pub models: Vec<UsageModelSlice>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename_all = "camelCase")]
pub(crate) struct UsageKeyOption {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename_all = "camelCase")]
pub(crate) struct UsagePage {
    pub as_of: String,
    pub mode: UsageMode,
    pub range: UsageRangeInfo,
    /// Keys in scope. All mode is sorted by tokens desc; single/compare keep A/B order.
    pub keys: Vec<UsageKey>,
    /// Per-Key details for every Key in scope: all mode sorted by tokens desc, single/compare in A/B order.
    pub details: Vec<UsageKeyDetail>,
    /// Every Key observed in logs (including deleted keys) plus unattributed usage if present.
    pub key_options: Vec<UsageKeyOption>,
    pub aggregate: UsageAggregate,
    pub summary: UsageSummary,
    pub previous_summary: Option<UsageSummary>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UsageQuery {
    pub range: Option<UsageRange>,
    pub mode: Option<UsageMode>,
    pub key: Option<String>,
    pub a: Option<String>,
    pub b: Option<String>,
}

struct NormalizedUsageQuery {
    range: UsageRange,
    mode: UsageMode,
    key: Option<String>,
    a: Option<String>,
    b: Option<String>,
}

fn nonempty(value: &Option<String>) -> Option<String> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn normalize_query(query: &UsageQuery) -> Result<NormalizedUsageQuery, &'static str> {
    let range = query.range.unwrap_or(UsageRange::Days7);
    let mode = query.mode.unwrap_or(UsageMode::All);
    match mode {
        UsageMode::All => Ok(NormalizedUsageQuery {
            range,
            mode,
            key: None,
            a: None,
            b: None,
        }),
        UsageMode::Single => {
            let key = nonempty(&query.key).ok_or("key is required in single mode")?;
            Ok(NormalizedUsageQuery {
                range,
                mode,
                key: Some(key),
                a: None,
                b: None,
            })
        }
        UsageMode::Compare => {
            let a = nonempty(&query.a).ok_or("a is required in compare mode")?;
            let b = nonempty(&query.b).ok_or("b is required in compare mode")?;
            if a == b {
                return Err("compare keys must be different");
            }
            Ok(NormalizedUsageQuery {
                range,
                mode,
                key: None,
                a: Some(a),
                b: Some(b),
            })
        }
    }
}

pub(crate) async fn get(
    State(state): State<CoreState>,
    Query(query): Query<UsageQuery>,
) -> Result<Json<UsagePage>, V3ApiError> {
    let normalized = normalize_query(&query)
        .map_err(|message| V3ApiError::invalid_request_at(&state, message))?;
    let now = state.sample_gateway_clock().0;
    let state_for_task = state.clone();
    let page = tokio::task::spawn_blocking(move || {
        let db = state_for_task.db.lock();
        query_usage_page(&db, now, &normalized)
    })
    .await
    .map_err(|_| V3ApiError::internal("usage aggregation task failed"))?
    .map_err(V3ApiError::internal)?;
    Ok(Json(page))
}

fn iso(epoch: i64) -> String {
    DateTime::<Utc>::from_timestamp(epoch, 0)
        .unwrap_or_else(|| DateTime::<Utc>::from_timestamp(0, 0).unwrap())
        .to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn choose_all_bucket(span_seconds: i64) -> i64 {
    if span_seconds <= 0 {
        return 86_400;
    }
    let span = span_seconds as u64;
    for &candidate in ALL_BUCKET_CANDIDATES {
        if span.div_ceil(candidate as u64) <= 24 {
            return candidate;
        }
    }
    let days = span.div_ceil(86_400).max(1);
    let rounded_days = days.div_ceil(365) * 365;
    rounded_days.saturating_mul(86_400) as i64
}

/// Days since Unix epoch -> Gregorian date (Howard Hinnant's civil calendar algorithm).
fn civil_from_days(days: i64) -> (i32, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    (year as i32, month as u32, day as u32)
}

/// Mon-Fri, Beijing 09:00-12:00 or 14:00-18:00, excluding embedded statutory holidays.
/// `local_day` is days since 1970-01-01 in Beijing wall time.
fn is_pricing_peak(local_day: i64, local_hour: u32) -> bool {
    let weekday = (local_day + 3).rem_euclid(7);
    if weekday > 4 {
        return false;
    }
    if !((9..12).contains(&local_hour) || (14..18).contains(&local_hour)) {
        return false;
    }
    let date = civil_from_days(local_day);
    !CN_HOLIDAY_DATES.contains(&date)
}

struct KeyAccumulator {
    name: String,
    summary: UsageSummary,
    trend: Vec<i64>,
    hours: [i64; 24],
    weekdays: [i64; 7],
    models: HashMap<String, i64>,
    active_days: HashSet<i64>,
}

impl KeyAccumulator {
    fn new(bucket_count: usize) -> Self {
        Self {
            name: String::new(),
            summary: UsageSummary::default(),
            trend: vec![0; bucket_count],
            hours: [0; 24],
            weekdays: [0; 7],
            models: HashMap::new(),
            active_days: HashSet::new(),
        }
    }
}

/// One streaming scan over [start, end) accumulates every current-range cross-section.
fn aggregate_request_rows(
    conn: &Connection,
    start_iso: &str,
    end_iso: &str,
    start_epoch: i64,
    bucket_seconds: i64,
    bucket_count: usize,
) -> anyhow::Result<HashMap<String, KeyAccumulator>> {
    let identity = if crate::db::compact_logs::active(conn)? {
        "(SELECT value FROM log_strings WHERE id=h.client_key_id),
         (SELECT value FROM log_strings WHERE id=h.client_key_name),
         (SELECT value FROM log_strings WHERE id=h.model)"
    } else {
        "h.client_key_id, h.client_key_name, h.model"
    };
    let sql = format!(
        "SELECT CAST(strftime('%s', h.timestamp) AS INTEGER),
                      {identity},
                      CASE WHEN h.logical_status = 'success' THEN 1 ELSE 0 END,
                      COALESCE(h.prompt_tokens, 0), COALESCE(h.completion_tokens, 0),
                      COALESCE(h.cached_tokens, 0), h.duration_ms
               FROM request_log_headers h INDEXED BY sqlite_autoindex_request_log_headers_1
               WHERE julianday(h.timestamp) >= julianday(?1)
                 AND julianday(h.timestamp) < julianday(?2)"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![start_iso, end_iso], |row| {
        Ok((
            row.get::<_, Option<i64>>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, i64>(6)?,
            row.get::<_, i64>(7)?,
            row.get::<_, Option<i64>>(8)?,
        ))
    })?;
    let mut out: HashMap<String, KeyAccumulator> = HashMap::new();
    for row in rows {
        let (epoch, key_id, key_name, model, successful, prompt, completion, cached, duration) =
            row?;
        let Some(epoch) = epoch else {
            continue;
        };
        let id = key_id
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| UNATTRIBUTED_KEY_ID.to_string());
        let acc = out
            .entry(id)
            .or_insert_with(|| KeyAccumulator::new(bucket_count));
        if let Some(name) = key_name {
            if !name.is_empty() {
                acc.name = name;
            }
        }
        let tokens = prompt + completion;
        let s = &mut acc.summary;
        s.tokens += tokens;
        s.prompt_tokens += prompt;
        s.completion_tokens += completion;
        s.cached_tokens += cached;
        s.requests += 1;
        s.successful_requests += successful;
        if let Some(ms) = duration {
            s.duration_sum_ms += ms;
            s.duration_count += 1;
        }

        let local = epoch + BEIJING_OFFSET_SECONDS;
        let local_day = local.div_euclid(86_400);
        let local_hour = (local.rem_euclid(86_400) / 3600) as u32;
        let weekday = ((local_day + 3).rem_euclid(7)) as usize; // index 0 = Monday
        if is_pricing_peak(local_day, local_hour) {
            s.peak_tokens += tokens;
            s.peak_requests += 1;
        } else {
            s.low_tokens += tokens;
            s.low_requests += 1;
        }
        acc.active_days.insert(local_day);
        acc.hours[local_hour as usize] += tokens;
        acc.weekdays[weekday] += tokens;
        if let Some(model) = model {
            *acc.models.entry(model).or_insert(0) += tokens;
        }
        if bucket_count > 0 {
            let bucket = (epoch - start_epoch) / bucket_seconds;
            if bucket >= 0 && (bucket as usize) < bucket_count {
                acc.trend[bucket as usize] += tokens;
            }
        }
    }
    for acc in out.values_mut() {
        acc.summary.active_days = acc.active_days.len() as i64;
    }
    Ok(out)
}

struct PreviousAccumulator {
    summary: UsageSummary,
    active_days: HashSet<i64>,
}

/// Previous-period comparison needs only per-Key totals and distinct active dates;
/// skip names, models and every breakdown allocation to keep range switches fast.
fn aggregate_previous_rows(
    conn: &Connection,
    start_iso: &str,
    end_iso: &str,
) -> anyhow::Result<HashMap<String, PreviousAccumulator>> {
    let key = if crate::db::compact_logs::active(conn)? {
        "(SELECT value FROM log_strings WHERE id=h.client_key_id)"
    } else {
        "h.client_key_id"
    };
    let sql = format!(
        "SELECT CAST(strftime('%s', h.timestamp) AS INTEGER), {key},
                      CASE WHEN h.logical_status = 'success' THEN 1 ELSE 0 END,
                      COALESCE(h.prompt_tokens, 0), COALESCE(h.completion_tokens, 0),
                      COALESCE(h.cached_tokens, 0), h.duration_ms
               FROM request_log_headers h INDEXED BY sqlite_autoindex_request_log_headers_1
               WHERE julianday(h.timestamp) >= julianday(?1)
                 AND julianday(h.timestamp) < julianday(?2)"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![start_iso, end_iso], |row| {
        Ok((
            row.get::<_, Option<i64>>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, Option<i64>>(6)?,
        ))
    })?;
    let mut out: HashMap<String, PreviousAccumulator> = HashMap::new();
    for row in rows {
        let (epoch, key_id, successful, prompt, completion, cached, duration) = row?;
        let Some(epoch) = epoch else {
            continue;
        };
        let id = key_id
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| UNATTRIBUTED_KEY_ID.to_string());
        let acc = out.entry(id).or_insert_with(|| PreviousAccumulator {
            summary: UsageSummary::default(),
            active_days: HashSet::new(),
        });
        let tokens = prompt + completion;
        let s = &mut acc.summary;
        s.tokens += tokens;
        s.prompt_tokens += prompt;
        s.completion_tokens += completion;
        s.cached_tokens += cached;
        s.requests += 1;
        s.successful_requests += successful;
        if let Some(ms) = duration {
            s.duration_sum_ms += ms;
            s.duration_count += 1;
        }
        let local = epoch + BEIJING_OFFSET_SECONDS;
        let local_day = local.div_euclid(86_400);
        let local_hour = (local.rem_euclid(86_400) / 3600) as u32;
        if is_pricing_peak(local_day, local_hour) {
            s.peak_tokens += tokens;
            s.peak_requests += 1;
        } else {
            s.low_tokens += tokens;
            s.low_requests += 1;
        }
        acc.active_days.insert(local_day);
    }
    for acc in out.values_mut() {
        acc.summary.active_days = acc.active_days.len() as i64;
    }
    Ok(out)
}

fn add_summary(target: &mut UsageSummary, source: &UsageSummary) {
    target.tokens += source.tokens;
    target.prompt_tokens += source.prompt_tokens;
    target.completion_tokens += source.completion_tokens;
    target.cached_tokens += source.cached_tokens;
    target.requests += source.requests;
    target.successful_requests += source.successful_requests;
    target.duration_sum_ms += source.duration_sum_ms;
    target.duration_count += source.duration_count;
    target.active_days += source.active_days;
    target.peak_tokens += source.peak_tokens;
    target.low_tokens += source.low_tokens;
    target.peak_requests += source.peak_requests;
    target.low_requests += source.low_requests;
}

fn summarize_scope(keys: &HashMap<String, KeyAccumulator>, ids: &[String]) -> UsageSummary {
    let mut summary = UsageSummary::default();
    let mut active_days = HashSet::new();
    for id in ids {
        if let Some(acc) = keys.get(id) {
            add_summary(&mut summary, &acc.summary);
            active_days.extend(acc.active_days.iter().copied());
        }
    }
    summary.active_days = active_days.len() as i64;
    summary
}

fn summarize_previous_scope(
    keys: &HashMap<String, PreviousAccumulator>,
    ids: &[String],
) -> UsageSummary {
    let mut summary = UsageSummary::default();
    let mut active_days = HashSet::new();
    for id in ids {
        if let Some(acc) = keys.get(id) {
            add_summary(&mut summary, &acc.summary);
            active_days.extend(acc.active_days.iter().copied());
        }
    }
    summary.active_days = active_days.len() as i64;
    summary
}

fn sorted_models(models: &HashMap<String, i64>) -> Vec<UsageModelSlice> {
    let mut out: Vec<_> = models
        .iter()
        .filter(|(_, tokens)| **tokens > 0)
        .map(|(model, tokens)| UsageModelSlice {
            model: model.clone(),
            tokens: *tokens,
        })
        .collect();
    out.sort_by(|a, b| b.tokens.cmp(&a.tokens).then_with(|| a.model.cmp(&b.model)));
    out
}

fn resolve_name(id: &str, sql_name: &str, option_names: &HashMap<String, String>) -> String {
    if id == UNATTRIBUTED_KEY_ID {
        return UNATTRIBUTED_KEY_NAME.to_string();
    }
    if let Some(name) = option_names.get(id).filter(|name| !name.is_empty()) {
        return name.clone();
    }
    if !sql_name.is_empty() {
        return sql_name.to_string();
    }
    id.to_string()
}

fn query_usage_page(
    db: &Database,
    now: DateTime<Utc>,
    query: &NormalizedUsageQuery,
) -> anyhow::Result<UsagePage> {
    let conn = &db.conn;
    let end_epoch = now.timestamp();
    let end_iso = iso(end_epoch);
    let (start_epoch, bucket_seconds, bucket_count, previous_window) = match query.range {
        UsageRange::All => {
            let earliest: Option<i64> = conn.query_row(
                "SELECT MIN(CAST(strftime('%s', timestamp) AS INTEGER)) FROM request_log_headers WHERE julianday(timestamp) < julianday(?1)",
                params![end_iso], |row| row.get(0),
            )?;
            let start = earliest.unwrap_or(end_epoch);
            let span = (end_epoch - start).max(0);
            let bucket = choose_all_bucket(span);
            let count = if span > 0 {
                ((span + bucket - 1) / bucket) as usize
            } else {
                0
            };
            (start, bucket, count, None)
        }
        UsageRange::Hours24 => {
            let d = 86_400;
            (
                end_epoch - d,
                3_600,
                24,
                Some((end_epoch - 2 * d, end_epoch - d)),
            )
        }
        UsageRange::Days3 => {
            let d = 3 * 86_400;
            (
                end_epoch - d,
                3 * 3_600,
                24,
                Some((end_epoch - 2 * d, end_epoch - d)),
            )
        }
        UsageRange::Days7 => {
            let d = 7 * 86_400;
            (
                end_epoch - d,
                6 * 3_600,
                28,
                Some((end_epoch - 2 * d, end_epoch - d)),
            )
        }
        UsageRange::Days30 => {
            let d = 30 * 86_400;
            (
                end_epoch - d,
                86_400,
                30,
                Some((end_epoch - 2 * d, end_epoch - d)),
            )
        }
        UsageRange::Months3 => {
            let d = 90 * 86_400;
            (
                end_epoch - d,
                7 * 86_400,
                13,
                Some((end_epoch - 2 * d, end_epoch - d)),
            )
        }
    };
    let start_iso = iso(start_epoch);
    let bucket_starts: Vec<String> = (0..bucket_count)
        .map(|i| iso(start_epoch + i as i64 * bucket_seconds))
        .collect();

    // The read model already snapshots every Key id/name; grouping headers is
    // far cheaper than forward_logs' per-Key correlated latest-name subquery.
    // Disabled, deleted and dangling Keys still appear because their requests
    // remain in this table.
    let mut options: Vec<UsageKeyOption> = Vec::new();
    let mut has_unattributed = false;
    {
        let mut stmt = conn.prepare(if crate::db::compact_logs::active(conn)? {
            "WITH pairs AS MATERIALIZED (
                SELECT DISTINCT client_key_id, client_key_name FROM request_log_headers
             )
             SELECT COALESCE(k.value, ''), COALESCE(MAX(NULLIF(n.value, '')), '')
             FROM pairs h
             LEFT JOIN log_strings k ON k.id=h.client_key_id
             LEFT JOIN log_strings n ON n.id=h.client_key_name
             GROUP BY 1 ORDER BY 2 ASC, 1 ASC"
        } else {
            "SELECT COALESCE(h.client_key_id, ''), COALESCE(MAX(NULLIF(h.client_key_name, '')), '')
             FROM request_log_headers h
             GROUP BY 1
             ORDER BY 2 ASC, 1 ASC"
        })?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, name) = row?;
            if id.is_empty() {
                has_unattributed = true;
            } else {
                options.push(UsageKeyOption { id, name });
            }
        }
    }
    if has_unattributed {
        options.push(UsageKeyOption {
            id: UNATTRIBUTED_KEY_ID.to_string(),
            name: UNATTRIBUTED_KEY_NAME.to_string(),
        });
    }
    let option_names: HashMap<String, String> = options
        .iter()
        .map(|key| (key.id.clone(), key.name.clone()))
        .collect();

    let current = aggregate_request_rows(
        conn,
        &start_iso,
        &end_iso,
        start_epoch,
        bucket_seconds,
        bucket_count,
    )?;
    let previous = if let Some((prev_start, prev_end)) = previous_window {
        Some(aggregate_previous_rows(
            conn,
            &iso(prev_start),
            &iso(prev_end),
        )?)
    } else {
        None
    };

    let selected_ids: Vec<String> = match query.mode {
        UsageMode::All => {
            let mut ids: Vec<String> = current
                .iter()
                .filter(|(_, acc)| acc.summary.requests > 0)
                .map(|(id, _)| id.clone())
                .collect();
            ids.sort_by(|a, b| {
                let an = &current[a].name;
                let bn = &current[b].name;
                let asum = &current[a].summary;
                let bsum = &current[b].summary;
                bsum.tokens
                    .cmp(&asum.tokens)
                    .then_with(|| bsum.requests.cmp(&asum.requests))
                    .then_with(|| {
                        resolve_name(a, an, &option_names).cmp(&resolve_name(b, bn, &option_names))
                    })
                    .then_with(|| a.cmp(b))
            });
            ids
        }
        UsageMode::Single => vec![query.key.clone().unwrap()],
        UsageMode::Compare => vec![query.a.clone().unwrap(), query.b.clone().unwrap()],
    };

    let keys: Vec<UsageKey> = selected_ids
        .iter()
        .map(|id| {
            let (sql_name, summary, trend) = match current.get(id) {
                Some(acc) => (acc.name.as_str(), acc.summary.clone(), acc.trend.clone()),
                None => ("", UsageSummary::default(), vec![0; bucket_count]),
            };
            UsageKey {
                id: id.clone(),
                name: resolve_name(id, sql_name, &option_names),
                summary,
                trend,
            }
        })
        .collect();

    let details: Vec<UsageKeyDetail> = selected_ids
        .iter()
        .map(|id| match current.get(id) {
            Some(acc) => UsageKeyDetail {
                id: id.clone(),
                hours: acc.hours.to_vec(),
                weekdays: acc.weekdays.to_vec(),
                models: sorted_models(&acc.models),
            },
            None => UsageKeyDetail {
                id: id.clone(),
                hours: vec![0; 24],
                weekdays: vec![0; 7],
                models: Vec::new(),
            },
        })
        .collect();

    let mut hours = vec![0i64; 24];
    let mut weekdays = vec![0i64; 7];
    let mut model_totals: HashMap<String, i64> = HashMap::new();
    for id in &selected_ids {
        if let Some(acc) = current.get(id) {
            for (target, value) in hours.iter_mut().zip(acc.hours.iter()) {
                *target += *value;
            }
            for (target, value) in weekdays.iter_mut().zip(acc.weekdays.iter()) {
                *target += *value;
            }
            for (model, tokens) in &acc.models {
                *model_totals.entry(model.clone()).or_insert(0) += *tokens;
            }
        }
    }

    let summary = summarize_scope(&current, &selected_ids);
    let previous_summary = match (&previous, previous_window) {
        (Some(previous_keys), Some(_)) => {
            let ids: Vec<String> = if query.mode == UsageMode::All {
                previous_keys.keys().cloned().collect()
            } else {
                selected_ids.clone()
            };
            if ids.iter().any(|id| previous_keys.contains_key(id)) {
                Some(summarize_previous_scope(previous_keys, &ids))
            } else {
                None
            }
        }
        _ => None,
    };

    let previous_start = previous_window.map(|(s, _)| iso(s));
    let previous_end = previous_window.map(|(_, e)| iso(e));
    Ok(UsagePage {
        as_of: iso(end_epoch),
        mode: query.mode,
        range: UsageRangeInfo {
            range: query.range,
            start: start_iso,
            end: end_iso,
            previous_start,
            previous_end,
            bucket_seconds,
            bucket_starts,
            holiday_calendar_years: USAGE_CALENDAR_YEARS.to_vec(),
        },
        keys,
        details,
        key_options: options,
        aggregate: UsageAggregate {
            hours,
            weekdays,
            models: sorted_models(&model_totals),
        },
        summary,
        previous_summary,
    })
}

#[cfg(test)]
mod tests;
