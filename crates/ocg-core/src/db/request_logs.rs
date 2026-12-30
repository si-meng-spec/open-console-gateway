//! Persisted read model for logical requests.
//!
//! `request_log_headers` stores one pre-aggregated row per request group and
//! `request_log_attempt_facets` stores each attempt's identity for candidate
//! lookup. Both are populated from `forward_logs` by the v69 migration and
//! kept current by row triggers on the raw log table. Identity predicates must
//! all match one facet row; the selected logical request then keeps every
//! attempt. The newest attempt, including `streaming` and `outcome_unknown`,
//! supplies the logical outcome. `attempt = 0` adds no upstream attempt.
//! Duration is that newest row's `duration_ms` only.

use std::path::Path;

use rusqlite::{Connection, Transaction, TransactionBehavior, params_from_iter, types::Value};

use super::{
    Database, PRE_V68_BACKUP_FILE_PREFIX, PRE_V69_BACKUP_FILE_PREFIX, compact_logs,
    create_pre_version_backup, ensure_column, forward_log_from_row, schema_version_on,
};
use crate::log_types::{
    LogReadError, RequestLog, RequestLogPage, RequestLogQuery, RequestLogSummary,
    normalize_request_query, parse_request_log_key,
};
use crate::models::{ForwardLog, ForwardLogNativeAttribution};

pub(crate) struct RequestAttemptRecord {
    pub log: ForwardLog,
    pub attribution: ForwardLogNativeAttribution,
}

/// Replace the single-column Key index with a composite covering index for
/// candidate request-group lookup. The old index is a strict prefix of the
/// new one, so keeping both would only add write and disk overhead.
pub(crate) fn migrate_to_v68(
    conn: &Connection,
    db_path: &Path,
    is_fresh: bool,
) -> anyhow::Result<()> {
    let version = schema_version_on(conn)?;
    if version >= 68 {
        return Ok(());
    }
    anyhow::ensure!(version == 67, "v68 requires schema v67");
    if !is_fresh {
        create_pre_version_backup(conn, db_path, PRE_V68_BACKUP_FILE_PREFIX, 67)?;
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let locked = schema_version_on(&tx)?;
    if locked >= 68 {
        tx.commit()?;
        return Ok(());
    }
    anyhow::ensure!(
        locked == 67,
        "v68 writer lock observed schema {locked}, expected 67"
    );
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_forward_logs_client_key_group
             ON forward_logs(client_key_id, request_group_key);
         DROP INDEX IF EXISTS idx_forward_logs_client_key;
         INSERT OR REPLACE INTO schema_version(version) VALUES (68);",
    )?;
    tx.commit()?;
    Ok(())
}

/// Version 69 materializes the logical-request read model. It adds two derived
/// tables, backfills them from forward_logs and installs synchronous triggers
/// so every direct log write, identity patch or delete keeps both tables
/// consistent. The raw forward_logs rows and their receipts are not rewritten.
pub(crate) fn migrate_to_v69(
    conn: &Connection,
    db_path: &Path,
    is_fresh: bool,
) -> anyhow::Result<()> {
    let version = schema_version_on(conn)?;
    if version >= 69 {
        return Ok(());
    }
    anyhow::ensure!(version == 68, "v69 requires schema v68");
    if !is_fresh {
        create_pre_version_backup(conn, db_path, PRE_V69_BACKUP_FILE_PREFIX, 68)?;
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let locked = schema_version_on(&tx)?;
    if locked >= 69 {
        tx.commit()?;
        return Ok(());
    }
    anyhow::ensure!(
        locked == 68,
        "v69 writer lock observed schema {locked}, expected 68"
    );
    ensure_request_log_projection_columns(&tx)?;
    tx.execute_batch(REQUEST_LOG_CACHE_DDL)?;
    let backfill = request_log_header_backfill_sql();
    tx.execute(
        &format!("INSERT INTO request_log_headers ({REQUEST_LOG_HEADER_COLUMNS}) {backfill}"),
        [],
    )?;
    tx.execute_batch(REQUEST_LOG_FACETS_BACKFILL_SQL)?;
    tx.execute_batch(REQUEST_LOG_CACHE_INDEXES)?;
    tx.execute_batch(&request_log_cache_trigger_sql())?;
    tx.execute_batch(
        "ANALYZE request_log_headers;
         ANALYZE request_log_attempt_facets;
         INSERT OR REPLACE INTO schema_version(version) VALUES (69);",
    )?;
    tx.commit()?;
    Ok(())
}

/// Very small early-schema fixtures can reach v68 with only the base log
/// columns they exercised. Real historical databases gained the rest through
/// earlier migrations, but adding any missing projection input here keeps the
/// v69 backfill and triggers total: without it, those rows could not be read.
fn ensure_request_log_projection_columns(tx: &Transaction<'_>) -> anyhow::Result<()> {
    for (column, definition) in [
        ("timestamp", "TEXT NOT NULL DEFAULT ''"),
        ("model", "TEXT NOT NULL DEFAULT ''"),
        ("account_id", "TEXT NOT NULL DEFAULT ''"),
        ("account_name", "TEXT NOT NULL DEFAULT ''"),
        ("status", "TEXT NOT NULL DEFAULT ''"),
        ("http_status", "INTEGER"),
        ("prompt_tokens", "INTEGER NOT NULL DEFAULT 0"),
        ("completion_tokens", "INTEGER NOT NULL DEFAULT 0"),
        ("cached_tokens", "INTEGER NOT NULL DEFAULT 0"),
        ("request_id", "TEXT"),
        ("attempt", "INTEGER"),
        ("error_source", "TEXT"),
        ("error_stage", "TEXT"),
        ("duration_ms", "INTEGER"),
        ("client_key_id", "TEXT"),
        ("client_key_name", "TEXT"),
        ("route_account_id", "TEXT"),
        ("provider_id", "TEXT"),
        ("credential_account_id", "TEXT"),
        ("requested_model", "TEXT"),
        ("resolved_alias", "TEXT"),
        ("upstream_model", "TEXT"),
        ("route", "TEXT NOT NULL DEFAULT ''"),
    ] {
        ensure_column(tx, "forward_logs", column, definition)?;
    }
    Ok(())
}

const ATTEMPT_SELECT: &str =
    "SELECT id, timestamp, model, account_id, account_name, status, http_status, route,
    prompt_tokens, completion_tokens, cached_tokens, cache_creation_tokens, cost,
    pricing_revision_id, quota_multiplier, local_adjustment_multiplier,
    service_tier, cost_state, error_message, request_id, attempt,
    error_source, error_stage, duration_ms, diagnostic_json,
    client_key_id, client_key_name, route_account_id, provider_id,
    credential_account_id, raw_cost_usd, quota_debit, effective_paid_cost_usd,
    requested_model, resolved_alias, upstream_model,
    native_cost_value, native_cost_unit, native_cost_currency";

const REQUEST_LOG_HEADER_COLUMNS: &str = "request_key, timestamp, logical_status, http_status,
    model, requested_model, resolved_alias, upstream_model, duration_ms, request_id, is_legacy,
    client_key_id, client_key_name, provider_id, account_id, account_name, route_account_id,
    credential_account_id, route, recorded_row_count, attempt_count, prompt_tokens,
    completion_tokens, cached_tokens";

const REQUEST_LOG_ITEM_COLUMNS: &str = "h.request_key, h.request_id, h.timestamp,
    h.logical_status, h.http_status, h.model, h.requested_model, h.resolved_alias,
    h.upstream_model, h.attempt_count, h.recorded_row_count, h.prompt_tokens,
    h.completion_tokens, h.cached_tokens, h.duration_ms, h.is_legacy, h.client_key_id,
    h.client_key_name, h.provider_id, h.account_id, h.account_name, h.route_account_id,
    h.credential_account_id, h.route";

const REQUEST_LOG_CACHE_DDL: &str = r#"
DROP TRIGGER IF EXISTS trg_forward_logs_request_cache_insert;
DROP TRIGGER IF EXISTS trg_forward_logs_request_cache_update;
DROP TRIGGER IF EXISTS trg_forward_logs_request_cache_update_old_key;
DROP TRIGGER IF EXISTS trg_forward_logs_request_cache_delete;
DROP TABLE IF EXISTS request_log_attempt_facets;
DROP TABLE IF EXISTS request_log_headers;
CREATE TABLE request_log_headers (
    request_key TEXT NOT NULL PRIMARY KEY,
    timestamp TEXT NOT NULL,
    logical_status TEXT NOT NULL,
    http_status INTEGER,
    model TEXT NOT NULL,
    requested_model TEXT,
    resolved_alias TEXT,
    upstream_model TEXT,
    duration_ms INTEGER,
    request_id TEXT,
    is_legacy INTEGER NOT NULL,
    client_key_id TEXT,
    client_key_name TEXT,
    provider_id TEXT,
    account_id TEXT NOT NULL,
    account_name TEXT NOT NULL,
    route_account_id TEXT,
    credential_account_id TEXT,
    route TEXT NOT NULL,
    recorded_row_count INTEGER NOT NULL,
    attempt_count INTEGER NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    cached_tokens INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE request_log_attempt_facets (
    request_key TEXT NOT NULL,
    forward_log_id INTEGER NOT NULL,
    client_key_id TEXT,
    provider_id TEXT,
    account_id TEXT NOT NULL,
    route_account_id TEXT,
    credential_account_id TEXT,
    request_id TEXT,
    model TEXT NOT NULL,
    requested_model TEXT,
    resolved_alias TEXT,
    upstream_model TEXT,
    PRIMARY KEY(request_key, forward_log_id)
) WITHOUT ROWID;
"#;

const REQUEST_LOG_FACETS_BACKFILL_SQL: &str = "INSERT INTO request_log_attempt_facets
    (request_key, forward_log_id, client_key_id, provider_id, account_id, route_account_id,
     credential_account_id, request_id, model, requested_model, resolved_alias, upstream_model)
    SELECT request_group_key, id, client_key_id, provider_id, account_id, route_account_id,
           credential_account_id, request_id, model, requested_model, resolved_alias,
           upstream_model
    FROM forward_logs";

pub(super) const REQUEST_LOG_CACHE_INDEXES: &str = r#"
CREATE INDEX idx_request_log_headers_time
    ON request_log_headers(timestamp DESC, request_key ASC);
CREATE INDEX idx_request_log_headers_time_instant
    ON request_log_headers(julianday(timestamp), request_key);
CREATE INDEX idx_request_log_headers_status_cover
    ON request_log_headers(logical_status, timestamp, attempt_count, prompt_tokens,
                           completion_tokens, cached_tokens);
CREATE INDEX idx_request_log_facets_key
    ON request_log_attempt_facets(client_key_id, request_key);
CREATE INDEX idx_request_log_facets_provider
    ON request_log_attempt_facets(provider_id, request_key);
CREATE INDEX idx_request_log_facets_account
    ON request_log_attempt_facets(account_id, request_key);
CREATE INDEX idx_request_log_facets_route
    ON request_log_attempt_facets(route_account_id, request_key);
CREATE INDEX idx_request_log_facets_credential
    ON request_log_attempt_facets(credential_account_id, request_key);
CREATE INDEX idx_request_log_facets_request_id
    ON request_log_attempt_facets(request_id, request_key);
"#;

const REQUEST_LOG_CACHE_REFRESH_SQL: &str = r#"
DELETE FROM request_log_headers WHERE request_key = __KEY__;
INSERT INTO request_log_headers (request_key, timestamp, logical_status, http_status, model,
    requested_model, resolved_alias, upstream_model, duration_ms, request_id, is_legacy,
    client_key_id, client_key_name, provider_id, account_id, account_name, route_account_id,
    credential_account_id, route, recorded_row_count, attempt_count, prompt_tokens,
    completion_tokens, cached_tokens)
WITH newest AS (
    SELECT request_group_key AS request_key,
           timestamp,
           CASE WHEN status = 'success' OR status LIKE 'success\_%' ESCAPE '\'
                THEN 'success' ELSE status END AS logical_status,
           http_status,
           model,
           NULLIF(requested_model, '') AS requested_model,
           NULLIF(resolved_alias, '') AS resolved_alias,
           NULLIF(upstream_model, '') AS upstream_model,
           duration_ms,
           CASE WHEN request_group_key LIKE 'request:%' THEN request_id ELSE NULL END AS request_id,
           CASE WHEN request_group_key LIKE 'legacy:%' THEN 1 ELSE 0 END AS is_legacy,
           client_key_id, client_key_name, provider_id, account_id, account_name,
           route_account_id, credential_account_id, route
    FROM forward_logs
    WHERE request_group_key = __KEY__
    ORDER BY COALESCE(attempt, -1) DESC, timestamp DESC, id DESC
    LIMIT 1
), agg AS (
    SELECT COUNT(*) AS recorded_row_count,
           COALESCE(SUM(CASE
               WHEN attempt = 0 THEN 0
               WHEN attempt IS NOT NULL AND account_id = '' AND route = '' THEN 0
               WHEN error_source = 'gateway' AND error_stage IN (
                   'credential', 'local_policy_skip', 'recovery_capacity',
                   'resource_wait', 'request_budget'
               ) THEN 0
               ELSE 1
           END), 0) AS attempt_count,
           COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
           COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
           COALESCE(SUM(cached_tokens), 0) AS cached_tokens
    FROM forward_logs
    WHERE request_group_key = __KEY__
)
SELECT n.request_key, n.timestamp, n.logical_status, n.http_status, n.model,
       n.requested_model, n.resolved_alias, n.upstream_model, n.duration_ms, n.request_id,
       n.is_legacy, n.client_key_id, n.client_key_name, n.provider_id, n.account_id,
       n.account_name, n.route_account_id, n.credential_account_id, n.route,
       a.recorded_row_count, a.attempt_count, a.prompt_tokens, a.completion_tokens,
       a.cached_tokens
FROM newest n CROSS JOIN agg a;
DELETE FROM request_log_attempt_facets WHERE request_key = __KEY__;
INSERT INTO request_log_attempt_facets (request_key, forward_log_id, client_key_id, provider_id,
    account_id, route_account_id, credential_account_id, request_id, model, requested_model,
    resolved_alias, upstream_model)
SELECT request_group_key, id, client_key_id, provider_id, account_id, route_account_id,
       credential_account_id, request_id, model, requested_model, resolved_alias, upstream_model
FROM forward_logs
WHERE request_group_key = __KEY__;
"#;

pub(super) const REQUEST_LOG_CACHE_UPDATE_COLUMNS: &str =
    "id, timestamp, model, account_id, account_name, status, http_status, prompt_tokens,
     completion_tokens, cached_tokens, request_id, attempt, error_source, error_stage,
     duration_ms, client_key_id, client_key_name, route_account_id, provider_id,
     credential_account_id, requested_model, resolved_alias, upstream_model, route";

fn request_log_cache_refresh_sql(key: &str) -> String {
    REQUEST_LOG_CACHE_REFRESH_SQL.replace("__KEY__", key)
}

fn request_log_cache_trigger_sql() -> String {
    let refresh_new = request_log_cache_refresh_sql("NEW.request_group_key");
    let refresh_old = request_log_cache_refresh_sql("OLD.request_group_key");
    format!(
        "CREATE TRIGGER trg_forward_logs_request_cache_insert
         AFTER INSERT ON forward_logs
         BEGIN {refresh_new} END;
         CREATE TRIGGER trg_forward_logs_request_cache_update
         AFTER UPDATE OF {REQUEST_LOG_CACHE_UPDATE_COLUMNS} ON forward_logs
         BEGIN {refresh_new} END;
         CREATE TRIGGER trg_forward_logs_request_cache_update_old_key
         AFTER UPDATE OF request_id, id ON forward_logs
         WHEN OLD.request_group_key IS NOT NEW.request_group_key
         BEGIN {refresh_old} END;
         CREATE TRIGGER trg_forward_logs_request_cache_delete
         AFTER DELETE ON forward_logs
         BEGIN {refresh_old} END;"
    )
}

impl Database {
    pub fn query_request_logs(
        &self,
        query: &RequestLogQuery,
    ) -> std::result::Result<RequestLogPage, LogReadError> {
        query_request_logs_on(&self.conn, query)
    }

    #[cfg(test)]
    pub(crate) fn explain_request_logs(&self, query: &RequestLogQuery) -> anyhow::Result<String> {
        let query = normalize_request_query(query).map_err(|message| anyhow::anyhow!(message))?;
        let plan = request_log_sql_plan(&query, compact_logs::active(&self.conn)?);
        let sql = format!("EXPLAIN QUERY PLAN\n{}", plan.items_sql());
        let mut params = plan.params;
        params.push(Value::Integer(query.limit));
        params.push(Value::Integer(query.offset));
        explain(&self.conn, &sql, &params)
    }

    #[cfg(test)]
    pub(crate) fn explain_request_attempts(&self, request_key: &str) -> anyhow::Result<String> {
        let request_key =
            parse_request_log_key(request_key).map_err(|message| anyhow::anyhow!(message))?;
        explain(
            &self.conn,
            "EXPLAIN QUERY PLAN
             SELECT id FROM forward_logs
             WHERE request_group_key = ?1
             ORDER BY COALESCE(attempt, -1) ASC, id ASC",
            &[Value::Text(request_key)],
        )
    }
}

#[cfg(test)]
fn explain(conn: &rusqlite::Connection, sql: &str, params: &[Value]) -> anyhow::Result<String> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params_from_iter(params.iter()), |row| {
        let mut columns = Vec::new();
        for index in 0..row.as_ref().column_count() {
            columns.push(row.get::<_, String>(index).unwrap_or_default());
        }
        Ok(columns.join("|"))
    })?;
    let mut lines = Vec::new();
    for row in rows {
        lines.push(row?);
    }
    Ok(lines.join("\n"))
}

struct IdentityFilter {
    predicates: Vec<String>,
    params: Vec<Value>,
    next_index: usize,
}

impl IdentityFilter {
    fn new(first_index: usize) -> Self {
        Self {
            predicates: Vec::new(),
            params: Vec::new(),
            next_index: first_index,
        }
    }

    fn next_placeholder(&mut self) -> String {
        let placeholder = format!("?{}", self.next_index);
        self.next_index += 1;
        placeholder
    }

    fn bind(&mut self, predicate: &str, value: &str, compact: bool) {
        let placeholder = self.identity_placeholder(compact);
        self.predicates.push(predicate.replace("{}", &placeholder));
        self.params.push(Value::Text(value.to_string()));
    }

    fn identity_placeholder(&mut self, compact: bool) -> String {
        let param = self.next_placeholder();
        if compact {
            format!("(SELECT id FROM log_strings WHERE value = {param})")
        } else {
            param
        }
    }
}

fn identity_filter(
    query: &crate::log_types::NormalizedRequestQuery,
    first_index: usize,
    compact: bool,
) -> IdentityFilter {
    let mut filter = IdentityFilter::new(first_index);
    if let Some(value) = &query.request_id {
        filter.bind("attempt.request_id = {}", value, false);
    }
    if let Some(value) = &query.provider_id {
        filter.bind("attempt.provider_id = {}", value, compact);
    }
    if let Some(value) = &query.account_id {
        filter.bind("attempt.account_id = {}", value, compact);
    }
    if let Some(value) = &query.route_account_id {
        filter.bind("attempt.route_account_id = {}", value, compact);
    }
    if let Some(value) = &query.credential_account_id {
        filter.bind("attempt.credential_account_id = {}", value, compact);
    }
    if query.unattributed_key {
        filter
            .predicates
            .push("attempt.client_key_id IS NULL".to_string());
    } else if let Some(value) = &query.key_id {
        filter.bind("attempt.client_key_id = {}", value, compact);
    }
    if let Some(value) = &query.model {
        let placeholder = filter.identity_placeholder(compact);
        filter.predicates.push(format!(
            "(attempt.model = {placeholder} OR attempt.requested_model = {placeholder} OR attempt.resolved_alias = {placeholder} OR attempt.upstream_model = {placeholder})"
        ));
        filter.params.push(Value::Text(value.clone()));
    }
    filter
}

fn request_log_header_backfill_sql() -> String {
    r#"WITH newest AS (
    SELECT
        request_group_key AS request_key,
        timestamp,
        CASE
            WHEN status = 'success' OR status LIKE 'success\_%' ESCAPE '\' THEN 'success'
            ELSE status
        END AS logical_status,
        http_status,
        model,
        NULLIF(requested_model, '') AS requested_model,
        NULLIF(resolved_alias, '') AS resolved_alias,
        NULLIF(upstream_model, '') AS upstream_model,
        duration_ms,
        CASE
            WHEN request_group_key LIKE 'request:%' THEN request_id
            ELSE NULL
        END AS request_id,
        CASE
            WHEN request_group_key LIKE 'legacy:%' THEN 1
            ELSE 0
        END AS is_legacy,
        client_key_id,
        client_key_name,
        provider_id,
        account_id,
        account_name,
        route_account_id,
        credential_account_id,
        route,
        ROW_NUMBER() OVER (
            PARTITION BY request_group_key
            ORDER BY COALESCE(attempt, -1) DESC, timestamp DESC, id DESC
        ) AS rn
    FROM forward_logs
),
newest_one AS (SELECT * FROM newest WHERE rn = 1),
agg AS (
    SELECT
        request_group_key AS request_key,
        COUNT(*) AS recorded_row_count,
        COALESCE(SUM(CASE
            WHEN attempt = 0 THEN 0
            WHEN attempt IS NOT NULL AND account_id = '' AND route = '' THEN 0
            WHEN error_source = 'gateway' AND error_stage IN (
                'credential', 'local_policy_skip', 'recovery_capacity',
                'resource_wait', 'request_budget'
            ) THEN 0
            ELSE 1
        END), 0) AS attempt_count,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(cached_tokens), 0) AS cached_tokens
    FROM forward_logs
    GROUP BY request_group_key
)
SELECT
    n.request_key, n.timestamp, n.logical_status, n.http_status, n.model,
    n.requested_model, n.resolved_alias, n.upstream_model, n.duration_ms, n.request_id,
    n.is_legacy, n.client_key_id, n.client_key_name, n.provider_id, n.account_id,
    n.account_name, n.route_account_id, n.credential_account_id, n.route,
    a.recorded_row_count, a.attempt_count, a.prompt_tokens, a.completion_tokens,
    a.cached_tokens
FROM newest_one n
JOIN agg a ON a.request_key = n.request_key"#
        .to_string()
}

struct RequestLogSqlPlan {
    prefix: String,
    source: &'static str,
    filter: String,
    params: Vec<Value>,
}

impl RequestLogSqlPlan {
    fn summary_sql(&self) -> String {
        format!(
            "{}
SELECT COUNT(*),
       COALESCE(SUM(h.attempt_count), 0),
       COALESCE(SUM(h.prompt_tokens), 0),
       COALESCE(SUM(h.completion_tokens), 0),
       COALESCE(SUM(h.cached_tokens), 0)
{}
{}",
            self.prefix, self.source, self.filter
        )
    }

    fn items_sql(&self) -> String {
        format!(
            "{}
SELECT {REQUEST_LOG_ITEM_COLUMNS}
{}
{}
ORDER BY h.timestamp DESC, h.request_key ASC
LIMIT ? OFFSET ?",
            self.prefix, self.source, self.filter
        )
    }
}

fn request_log_sql_plan(
    query: &crate::log_types::NormalizedRequestQuery,
    compact: bool,
) -> RequestLogSqlPlan {
    let identities = identity_filter(query, 4, compact);
    let (prefix, source, identity_params) = if identities.predicates.is_empty() {
        (
            String::new(),
            if compact {
                "FROM request_log_header_text h"
            } else {
                "FROM request_log_headers h"
            },
            identities.params,
        )
    } else {
        // Candidate identity predicates live on the per-attempt facets table,
        // so all of them must match one facet row. The headers table then
        // applies the logical-request-level status/time filters and aggregates.
        let prefix = format!(
            "WITH candidates AS MATERIALIZED (
    SELECT DISTINCT attempt.request_key AS request_key
    FROM request_log_attempt_facets attempt
    WHERE {}
)",
            identities.predicates.join(" AND ")
        );
        (
            prefix,
            if compact {
                "FROM candidates c JOIN request_log_header_text h ON h.group_id = c.request_key"
            } else {
                "FROM candidates c JOIN request_log_headers h ON h.request_key = c.request_key"
            },
            identities.params,
        )
    };
    let mut params = vec![
        text_or_null(query.status.as_deref()),
        text_or_null(query.start_time.as_deref()),
        text_or_null(query.end_time.as_deref()),
    ];
    params.extend(identity_params);
    let filter = "WHERE (?1 IS NULL OR h.logical_status = ?1)
            AND (?2 IS NULL OR julianday(h.timestamp) >= julianday(?2))
            AND (?3 IS NULL OR julianday(h.timestamp) <= julianday(?3))"
        .to_string();
    RequestLogSqlPlan {
        prefix,
        source,
        filter,
        params,
    }
}

fn text_or_null(value: Option<&str>) -> Value {
    value.map_or(Value::Null, |value| Value::Text(value.to_string()))
}

fn request_log_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RequestLog> {
    Ok(RequestLog {
        request_key: row.get(0)?,
        request_id: row.get(1)?,
        timestamp: row.get(2)?,
        status: row.get(3)?,
        http_status: row.get(4)?,
        model: row.get(5)?,
        requested_model: row.get(6)?,
        resolved_alias: row.get(7)?,
        upstream_model: row.get(8)?,
        attempt_count: row.get(9)?,
        recorded_row_count: row.get(10)?,
        prompt_tokens: row.get(11)?,
        completion_tokens: row.get(12)?,
        cached_tokens: row.get(13)?,
        duration_ms: row.get(14)?,
        is_legacy: row.get::<_, i64>(15)? != 0,
        client_key_id: row.get(16)?,
        client_key_name: row.get(17)?,
        provider_id: row.get(18)?,
        account_id: row.get(19)?,
        account_name: row.get(20)?,
        route_account_id: row.get(21)?,
        credential_account_id: row.get(22)?,
        route: row.get(23)?,
    })
}

fn attempt_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RequestAttemptRecord> {
    let log = forward_log_from_row(row)?;
    let attribution = ForwardLogNativeAttribution {
        requested_model: row.get(33)?,
        resolved_alias: row.get(34)?,
        upstream_model: row.get(35)?,
        native_cost_value: row.get(36)?,
        native_cost_unit: row.get(37)?,
        native_cost_currency: row.get(38)?,
    };
    Ok(RequestAttemptRecord { log, attribution })
}

pub(crate) fn query_request_logs_on(
    conn: &rusqlite::Connection,
    query: &RequestLogQuery,
) -> std::result::Result<RequestLogPage, LogReadError> {
    let query = normalize_request_query(query).map_err(LogReadError::Invalid)?;
    let plan = request_log_sql_plan(&query, compact_logs::active(conn)?);
    let summary_sql = plan.summary_sql();
    let item_sql = plan.items_sql();
    let params = plan.params;
    let summary = conn
        .query_row(&summary_sql, params_from_iter(params.iter()), |row| {
            Ok(RequestLogSummary {
                total_requests: row.get(0)?,
                total_attempts: row.get(1)?,
                prompt_tokens: row.get(2)?,
                completion_tokens: row.get(3)?,
                cached_tokens: row.get(4)?,
            })
        })
        .map_err(LogReadError::from)?;
    let mut item_params = params;
    item_params.push(Value::Integer(query.limit));
    item_params.push(Value::Integer(query.offset));
    let mut stmt = conn.prepare(&item_sql).map_err(LogReadError::from)?;
    let items = stmt
        .query_map(params_from_iter(item_params.iter()), request_log_from_row)
        .map_err(LogReadError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(LogReadError::from)?;
    Ok(RequestLogPage {
        items,
        total: summary.total_requests,
        limit: query.limit,
        offset: query.offset,
        summary,
    })
}

pub(crate) fn query_request_attempts_on(
    conn: &rusqlite::Connection,
    request_key: &str,
) -> std::result::Result<Vec<RequestAttemptRecord>, LogReadError> {
    let request_key = parse_request_log_key(request_key).map_err(LogReadError::Invalid)?;
    let source = compact_logs::raw_reader(conn)?;
    let mut stmt = conn
        .prepare(&format!(
            "{ATTEMPT_SELECT} FROM {source}
             WHERE request_group_key = ?1
             ORDER BY COALESCE(attempt, -1) ASC, id ASC"
        ))
        .map_err(LogReadError::from)?;
    stmt.query_map([request_key], attempt_from_row)
        .map_err(LogReadError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(LogReadError::from)
}
