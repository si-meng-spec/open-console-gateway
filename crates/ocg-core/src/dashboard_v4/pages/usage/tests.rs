use super::*;
use crate::db::Database;
use chrono::DateTime;
use rusqlite::params;
use std::path::PathBuf;

struct Fixture {
    db: Option<Database>,
    dir: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("ocg-usage-analytics-{}", uuid::Uuid::new_v4()));
        let db = Database::open(dir.clone()).unwrap();
        Self { db: Some(db), dir }
    }

    fn db(&self) -> &Database {
        self.db.as_ref().unwrap()
    }

    #[allow(clippy::too_many_arguments)]
    fn insert(
        &self,
        timestamp: &str,
        request_id: &str,
        key: Option<(&str, &str)>,
        model: &str,
        status: &str,
        prompt: i64,
        completion: i64,
        cached: i64,
        duration: Option<i64>,
    ) {
        let ts = DateTime::parse_from_rfc3339(timestamp)
            .unwrap()
            .with_timezone(&Utc)
            .to_rfc3339();
        self.db().conn.execute(
            "INSERT INTO forward_logs
                (timestamp, model, account_id, account_name, status, prompt_tokens, completion_tokens,
                 cached_tokens, duration_ms, request_id, attempt, client_key_id, client_key_name)
             VALUES (?1, ?2, 'a1', 'a1', ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?10)",
            params![
                ts, model, status, prompt, completion, cached, duration, request_id,
                key.map(|value| value.0), key.map(|value| value.1),
            ],
        ).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.db.take();
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

fn fixed_now() -> DateTime<Utc> {
    DateTime::parse_from_rfc3339("2026-12-23T08:00:00+08:00")
        .unwrap()
        .with_timezone(&Utc)
}

fn all_query() -> NormalizedUsageQuery {
    NormalizedUsageQuery {
        range: UsageRange::All,
        mode: UsageMode::All,
        key: None,
        a: None,
        b: None,
    }
}

#[test]
fn compact_logs_keep_usage_periods_names_and_unattributed_keys() {
    let mut fixture = Fixture::new();
    for (id, day, key) in [
        ("old", 11, Some(("01", "Zulu"))),
        ("new", 20, Some(("01", "Alpha"))),
        ("anon", 21, None),
    ] {
        fixture.insert(
            &format!("2026-12-{day}T10:00:00+08:00"),
            id,
            key,
            "0001",
            "success",
            10,
            20,
            5,
            Some(15),
        );
    }
    let mut query = all_query();
    query.range = UsageRange::Days7;
    let snapshot = |db: &Database| {
        serde_json::to_value(query_usage_page(db, fixed_now(), &query).unwrap()).unwrap()
    };
    let expected = snapshot(fixture.db());
    fixture.db.take();
    let cipher = crate::crypto::StaticKeyCipher::new("usage-compact-test");
    Database::compact_logs(&fixture.dir, &cipher).unwrap();
    fixture.db = Some(Database::open(fixture.dir.clone()).unwrap());
    assert_eq!(snapshot(fixture.db()), expected);
}

#[test]
fn all_range_aggregates_tokens_peak_windows_holidays_and_models() {
    let fixture = Fixture::new();
    fixture.insert(
        "2026-12-16T10:00:00+08:00",
        "r1",
        Some(("k1", "主力")),
        "deepseek-v4.1-flash",
        "success",
        1000,
        200,
        300,
        Some(100),
    );
    fixture.insert(
        "2026-12-19T10:00:00+08:00",
        "r2",
        Some(("k1", "主力")),
        "deepseek-v4.1-flash",
        "success",
        500,
        100,
        100,
        Some(300),
    );
    fixture.insert(
        "2026-10-01T10:00:00+08:00",
        "r3",
        Some(("k2", "批处理")),
        "claude-sonnet-4.5",
        "success",
        800,
        100,
        0,
        Some(500),
    );
    fixture.insert(
        "2026-09-25T14:00:00+08:00",
        "r4",
        Some(("k2", "批处理")),
        "claude-sonnet-4.5",
        "success",
        200,
        50,
        100,
        None,
    );
    fixture.insert(
        "2026-06-19T09:03:00+08:00",
        "r5",
        None,
        "glm-5.3",
        "error",
        400,
        100,
        0,
        None,
    );
    fixture.insert(
        "2026-09-24T15:00:00+08:00",
        "r6",
        Some(("k2", "批处理")),
        "claude-sonnet-4.5",
        "success",
        600,
        100,
        300,
        Some(200),
    );
    fixture.insert(
        "2026-12-16T12:30:00+08:00",
        "r7",
        Some(("k1", "主力")),
        "deepseek-v4.1-flash",
        "success",
        300,
        50,
        100,
        Some(400),
    );

    let page = query_usage_page(fixture.db(), fixed_now(), &all_query()).unwrap();
    let s = &page.summary;
    assert_eq!(s.tokens, 4500);
    assert_eq!(s.prompt_tokens, 3800);
    assert_eq!(s.completion_tokens, 700);
    assert_eq!(s.cached_tokens, 900);
    assert_eq!(s.requests, 7);
    assert_eq!(s.successful_requests, 6);
    assert_eq!(s.duration_sum_ms, 1500);
    assert_eq!(s.duration_count, 5);
    assert_eq!(s.active_days, 6);
    // Beijing Mon-Fri peak: A (Wed 10:00) + F (Thu 15:00) only.
    // B weekend, C National Day, D Mid-Autumn, E Dragon Boat, G lunch 12:30 are low.
    assert_eq!(s.peak_tokens, 1900);
    assert_eq!(s.low_tokens, 2600);
    assert_eq!(s.peak_requests, 2);
    assert_eq!(s.low_requests, 5);
    assert_eq!(page.previous_summary, None);
    assert_eq!(page.details.len(), 3);
    assert_eq!(
        page.details
            .iter()
            .map(|d| d.id.as_str())
            .collect::<Vec<_>>(),
        vec!["k1", "k2", UNATTRIBUTED_KEY_ID]
    );
    assert_eq!(page.range.range, UsageRange::All);
    assert_eq!(page.range.holiday_calendar_years, vec![2025, 2026]);
    assert_eq!(page.range.bucket_seconds, 14 * 86_400);

    assert_eq!(page.keys.len(), 3);
    assert_eq!(page.keys[0].id, "k1");
    assert_eq!(page.keys[0].name, "主力");
    assert_eq!(page.keys[0].summary.tokens, 2150);
    assert_eq!(page.keys[1].id, "k2");
    assert_eq!(page.keys[1].summary.tokens, 1850);
    assert_eq!(page.keys[2].id, UNATTRIBUTED_KEY_ID);
    assert_eq!(page.keys[2].name, "未归属");
    assert_eq!(page.keys[2].summary.requests, 1);
    assert_eq!(page.keys[2].summary.tokens, 500);
    for key in &page.keys {
        assert_eq!(key.trend.len(), page.range.bucket_starts.len());
        assert_eq!(key.trend.iter().sum::<i64>(), key.summary.tokens);
    }

    assert_eq!(page.aggregate.hours[9], 500);
    assert_eq!(page.aggregate.hours[10], 2700);
    assert_eq!(page.aggregate.hours[12], 350);
    assert_eq!(page.aggregate.hours[14], 250);
    assert_eq!(page.aggregate.hours[15], 700);
    assert_eq!(page.aggregate.weekdays, vec![0, 0, 1550, 1600, 750, 600, 0]);
    let models: Vec<_> = page
        .aggregate
        .models
        .iter()
        .map(|m| (m.model.as_str(), m.tokens))
        .collect();
    assert_eq!(
        models,
        vec![
            ("deepseek-v4.1-flash", 2150),
            ("claude-sonnet-4.5", 1850),
            ("glm-5.3", 500)
        ]
    );
    assert!(page.key_options.iter().any(|k| k.id == UNATTRIBUTED_KEY_ID));
    assert!(
        page.key_options
            .iter()
            .any(|k| k.id == "k1" && k.name == "主力")
    );
}

#[test]
fn seven_day_range_returns_previous_period_and_selected_key_details() {
    let fixture = Fixture::new();
    fixture.insert(
        "2026-12-10T10:00:00+08:00",
        "p1",
        Some(("k1", "主力")),
        "deepseek-v4.1-flash",
        "success",
        1000,
        0,
        200,
        Some(100),
    );
    fixture.insert(
        "2026-12-20T10:00:00+08:00",
        "c1",
        Some(("k1", "主力")),
        "deepseek-v4.1-flash",
        "success",
        500,
        0,
        100,
        Some(200),
    );
    fixture.insert(
        "2026-12-21T10:00:00+08:00",
        "c2",
        Some(("k2", "批处理")),
        "claude-sonnet-4.5",
        "success",
        300,
        0,
        0,
        Some(300),
    );

    let now = fixed_now();
    let all = NormalizedUsageQuery {
        range: UsageRange::Days7,
        mode: UsageMode::All,
        key: None,
        a: None,
        b: None,
    };
    let page = query_usage_page(fixture.db(), now, &all).unwrap();
    assert_eq!(page.summary.tokens, 800);
    assert_eq!(page.summary.peak_tokens, 300); // Mon 10:00 is peak; Sunday is low.
    assert_eq!(page.summary.low_tokens, 500);
    assert_eq!(page.previous_summary.as_ref().unwrap().tokens, 1000);
    assert_eq!(
        page.range.previous_start.as_deref(),
        Some("2026-12-09T00:00:00Z")
    );
    assert_eq!(
        page.range.previous_end.as_deref(),
        Some("2026-12-16T00:00:00Z")
    );
    assert_eq!(page.range.bucket_starts.len(), 28);
    assert_eq!(
        page.keys.iter().map(|k| k.id.as_str()).collect::<Vec<_>>(),
        vec!["k1", "k2"]
    );
    assert_eq!(page.details.len(), 2);
    assert_eq!(page.details[0].hours[10], 500);
    assert_eq!(page.details[1].hours[10], 300);

    let single = NormalizedUsageQuery {
        range: UsageRange::Days7,
        mode: UsageMode::Single,
        key: Some("k1".into()),
        a: None,
        b: None,
    };
    let single_page = query_usage_page(fixture.db(), now, &single).unwrap();
    assert_eq!(single_page.keys.len(), 1);
    assert_eq!(single_page.keys[0].summary.tokens, 500);
    assert_eq!(single_page.summary.tokens, 500);
    assert_eq!(single_page.previous_summary.as_ref().unwrap().tokens, 1000);
    assert_eq!(single_page.details.len(), 1);
    assert_eq!(single_page.details[0].id, "k1");
    assert_eq!(single_page.details[0].hours[10], 500);
    assert_eq!(single_page.details[0].weekdays[6], 500);
    assert_eq!(single_page.aggregate.weekdays[6], 500);

    let compare = NormalizedUsageQuery {
        range: UsageRange::Days7,
        mode: UsageMode::Compare,
        key: None,
        a: Some("k1".into()),
        b: Some("k2".into()),
    };
    let compare_page = query_usage_page(fixture.db(), now, &compare).unwrap();
    assert_eq!(
        compare_page
            .keys
            .iter()
            .map(|k| k.id.as_str())
            .collect::<Vec<_>>(),
        vec!["k1", "k2"]
    );
    assert_eq!(compare_page.summary.tokens, 800);
    assert_eq!(compare_page.previous_summary.as_ref().unwrap().tokens, 1000);
    assert_eq!(compare_page.details.len(), 2);
    assert_eq!(compare_page.aggregate.hours[10], 800);
    assert_eq!(compare_page.aggregate.weekdays[6], 500);
    assert_eq!(compare_page.aggregate.weekdays[0], 300);
    assert_eq!(
        compare_page.details[0].models[0].model,
        "deepseek-v4.1-flash"
    );
    assert_eq!(compare_page.details[1].models[0].model, "claude-sonnet-4.5");
}

#[test]
fn query_normalization_defaults_and_rejects_invalid_selection() {
    let defaults = normalize_query(&UsageQuery::default()).unwrap();
    assert_eq!(defaults.range, UsageRange::Days7);
    assert_eq!(defaults.mode, UsageMode::All);

    let missing_key = normalize_query(&UsageQuery {
        mode: Some(UsageMode::Single),
        ..UsageQuery::default()
    });
    assert!(missing_key.is_err());
    let blank_key = normalize_query(&UsageQuery {
        mode: Some(UsageMode::Single),
        key: Some("  ".into()),
        ..UsageQuery::default()
    });
    assert!(blank_key.is_err());
    let same_compare = normalize_query(&UsageQuery {
        mode: Some(UsageMode::Compare),
        a: Some("k1".into()),
        b: Some(" k1 ".into()),
        ..UsageQuery::default()
    });
    assert!(same_compare.is_err());
    let valid_compare = normalize_query(&UsageQuery {
        mode: Some(UsageMode::Compare),
        a: Some("k1".into()),
        b: Some("k2".into()),
        ..UsageQuery::default()
    })
    .unwrap();
    assert_eq!(valid_compare.a.as_deref(), Some("k1"));
    assert_eq!(valid_compare.b.as_deref(), Some("k2"));
}

#[test]
fn empty_database_returns_empty_zero_filled_page() {
    let fixture = Fixture::new();
    let page = query_usage_page(fixture.db(), fixed_now(), &all_query()).unwrap();
    assert_eq!(page.summary.requests, 0);
    assert_eq!(page.summary.tokens, 0);
    assert!(page.keys.is_empty());
    assert!(page.aggregate.hours.iter().all(|value| *value == 0));
    assert!(page.aggregate.models.is_empty());
    assert!(page.range.bucket_starts.is_empty());
    assert_eq!(page.previous_summary, None);
}

#[test]
fn overall_active_days_are_distinct_across_keys() {
    let fixture = Fixture::new();
    fixture.insert(
        "2026-12-20T10:00:00+08:00",
        "d1",
        Some(("k1", "k1")),
        "m",
        "success",
        10,
        0,
        0,
        Some(100),
    );
    fixture.insert(
        "2026-12-20T11:00:00+08:00",
        "d2",
        Some(("k2", "k2")),
        "m",
        "success",
        20,
        0,
        0,
        Some(100),
    );
    fixture.insert(
        "2026-12-21T10:00:00+08:00",
        "d3",
        Some(("k1", "k1")),
        "m",
        "success",
        30,
        0,
        0,
        Some(100),
    );
    let query = NormalizedUsageQuery {
        range: UsageRange::Days7,
        mode: UsageMode::All,
        key: None,
        a: None,
        b: None,
    };
    let page = query_usage_page(fixture.db(), fixed_now(), &query).unwrap();
    assert_eq!(page.keys.len(), 2);
    assert_eq!(page.keys[0].summary.active_days, 2);
    assert_eq!(page.keys[1].summary.active_days, 1);
    // Both Keys were active on Dec 20; the aggregate counts that date once, not twice.
    assert_eq!(page.summary.active_days, 2);
    let single = NormalizedUsageQuery {
        range: UsageRange::Days7,
        mode: UsageMode::Single,
        key: Some("k2".into()),
        a: None,
        b: None,
    };
    assert_eq!(
        query_usage_page(fixture.db(), fixed_now(), &single)
            .unwrap()
            .summary
            .active_days,
        1
    );
    let compare = NormalizedUsageQuery {
        range: UsageRange::Days7,
        mode: UsageMode::Compare,
        key: None,
        a: Some("k1".into()),
        b: Some("k2".into()),
    };
    assert_eq!(
        query_usage_page(fixture.db(), fixed_now(), &compare)
            .unwrap()
            .summary
            .active_days,
        2
    );
}
