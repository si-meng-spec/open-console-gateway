-- BLOB affinity preserves incoming text verbatim, including numeric-looking
-- identifiers, until the AFTER trigger replaces it with an integer. NULL
-- and the dictionary entry for the empty string have different meanings.
CREATE TABLE log_strings (
    id INTEGER PRIMARY KEY,
    value TEXT NOT NULL UNIQUE
);
CREATE TABLE request_log_groups (
    id INTEGER PRIMARY KEY,
    value TEXT NOT NULL UNIQUE
);

CREATE TABLE v71_forward_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    model BLOB NOT NULL,
    account_id BLOB NOT NULL,
    account_name BLOB NOT NULL,
    status BLOB NOT NULL,
    http_status INTEGER,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    error_message TEXT,
    pricing_revision_id TEXT,
    quota_multiplier REAL,
    local_adjustment_multiplier REAL,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    service_tier TEXT,
    cost_state BLOB NOT NULL DEFAULT 'not_applicable',
    request_id TEXT,
    attempt INTEGER,
    error_source BLOB,
    error_stage BLOB,
    duration_ms INTEGER,
    diagnostic_json TEXT,
    client_key_id BLOB,
    client_key_name BLOB,
    route_account_id BLOB,
    provider_id BLOB,
    credential_account_id BLOB,
    raw_cost_usd REAL,
    quota_debit REAL,
    effective_paid_cost_usd REAL,
    requested_model BLOB,
    resolved_alias BLOB,
    upstream_model BLOB,
    native_cost_value REAL,
    native_cost_unit TEXT,
    native_cost_currency TEXT,
    route BLOB NOT NULL DEFAULT '',
    credit_receipt_json TEXT
);

CREATE TABLE v71_request_log_headers (
    request_key INTEGER NOT NULL PRIMARY KEY,
    timestamp TEXT NOT NULL,
    logical_status TEXT NOT NULL,
    http_status INTEGER,
    model INTEGER NOT NULL,
    requested_model INTEGER,
    resolved_alias INTEGER,
    upstream_model INTEGER,
    duration_ms INTEGER,
    request_id TEXT,
    is_legacy INTEGER NOT NULL,
    client_key_id INTEGER,
    client_key_name INTEGER,
    provider_id INTEGER,
    account_id INTEGER NOT NULL,
    account_name INTEGER NOT NULL,
    route_account_id INTEGER,
    credential_account_id INTEGER,
    route INTEGER NOT NULL,
    recorded_row_count INTEGER NOT NULL,
    attempt_count INTEGER NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    cached_tokens INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE v71_request_log_attempt_facets (
    request_key INTEGER NOT NULL,
    forward_log_id INTEGER NOT NULL,
    client_key_id INTEGER,
    provider_id INTEGER,
    account_id INTEGER NOT NULL,
    route_account_id INTEGER,
    credential_account_id INTEGER,
    request_id TEXT,
    model INTEGER NOT NULL,
    requested_model INTEGER,
    resolved_alias INTEGER,
    upstream_model INTEGER,
    PRIMARY KEY (request_key, forward_log_id)
) WITHOUT ROWID;
