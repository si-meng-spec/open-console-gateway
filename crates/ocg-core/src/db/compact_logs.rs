//! Opt-in v71. Only the offline CLI command can change the storage format.
//! Raw writers still bind text. A single statement interns it and refreshes
//! both projections; all three tables share the exact string snapshot.
use super::{
    Database, KeyCipher, create_pre_version_backup, open_guard::DatabaseOpenGuard, operation_logs,
    preflight_ciphertext_probes, request_logs, schema_version_on, sqlite_foreign_key_check,
    sqlite_quick_check,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use std::path::Path;

const FIELDS: &[&str] = &[
    "model",
    "account_id",
    "account_name",
    "status",
    "cost_state",
    "error_source",
    "error_stage",
    "client_key_id",
    "client_key_name",
    "route_account_id",
    "provider_id",
    "credential_account_id",
    "requested_model",
    "resolved_alias",
    "upstream_model",
    "route",
];
const RAW: &str = "forward_logs";
const HEADERS: &str = "request_log_headers";
const FACETS: &str = "request_log_attempt_facets";

pub(crate) fn active(conn: &Connection) -> rusqlite::Result<bool> {
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='log_strings')",
    )?
    .query_row([], |row| row.get(0))
}

pub(super) fn validate(conn: &Connection) -> Result<()> {
    ensure!(
        active(conn)? && super::table_exists(conn, "request_log_groups")?,
        "incomplete compact log dictionaries"
    );
    conn.prepare("SELECT model, request_group_key FROM forward_log_text LIMIT 0")?;
    conn.prepare("SELECT request_key, group_id FROM request_log_header_text LIMIT 0")?;
    let triggers: i64 = conn.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND tbl_name='forward_logs'
         AND name IN ('log_intern_insert','log_intern_update','log_project_update','log_project_old','log_project_delete')",
        [], |row| row.get(0))?;
    ensure!(triggers == 5, "incomplete compact log triggers");
    Ok(())
}

pub(crate) fn raw_reader(conn: &Connection) -> rusqlite::Result<&'static str> {
    Ok(if active(conn)? {
        "forward_log_text"
    } else {
        RAW
    })
}

/// Resolve the filter once so the account index stays usable.
pub(super) fn by_account(conn: &Connection) -> rusqlite::Result<(&'static str, &'static str)> {
    Ok(if active(conn)? {
        (
            "forward_log_text",
            "account_id_ref = (SELECT id FROM log_strings WHERE value=?1)",
        )
    } else {
        (RAW, "account_id = ?1")
    })
}

impl Database {
    /// Requires a stopped host. Re-running on v71 only retries file
    /// compaction, which SQLite must perform outside the schema transaction.
    pub fn compact_logs(data_dir: &Path, cipher: &dyn KeyCipher) -> Result<(u64, u64)> {
        let guard = DatabaseOpenGuard::acquire(data_dir)?;
        ensure!(
            guard.is_exclusive(),
            "stop the gateway before compacting its logs"
        );
        let path = data_dir.join("data.sqlite");
        let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let version = schema_version_on(&conn)?;
        ensure!(
            matches!(version, 70 | 71),
            "log compaction requires schema 70 or 71"
        );
        preflight_ciphertext_probes(&conn, Some(cipher))?;
        let bytes = || -> Result<u64> {
            Ok(conn.query_row(
                "SELECT page_count * page_size FROM pragma_page_count, pragma_page_size",
                [],
                |r| r.get(0),
            )?)
        };
        let before = bytes()?;
        conn.execute_batch("PRAGMA cache_size=-65536; PRAGMA temp_store=FILE;")?;
        if version == 70 {
            let backup = create_pre_version_backup(&conn, &path, "data.sqlite.pre-v71.", 70)?;
            sqlite_quick_check(&Connection::open_with_flags(
                backup,
                OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?)?;
            migrate(&conn).context("v71 log conversion rolled back")?;
        }
        validate(&conn)?;
        conn.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);")
            .context("schema 71 is committed; rerun compact-logs to reclaim free pages")?;
        sqlite_quick_check(&conn)?;
        sqlite_foreign_key_check(&conn)?;
        Ok((before, bytes()?))
    }
}

fn columns(conn: &Connection, table: &str) -> Result<Vec<String>> {
    Ok(conn
        .prepare("SELECT name FROM pragma_table_info(?1) ORDER BY cid")?
        .query_map([table], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

fn copy_table(conn: &Connection, table: &str) -> Result<Vec<String>> {
    let target = format!("v71_{table}");
    // Only use column names from the new, statically defined schema. Refuse
    // to discard a nonstandard column or silently coerce a missing field.
    let cols = columns(conn, &target)?;
    let old = columns(conn, table)?;
    ensure!(
        cols.len() == old.len() && cols.iter().all(|c| old.contains(c)),
        "unexpected v70 columns on {table}"
    );
    let strings = cols
        .iter()
        .filter(|c| FIELDS.contains(&c.as_str()))
        .map(String::as_str)
        .collect::<Vec<_>>();
    {
        // Select combinations in one pass instead of scanning a wide raw
        // ledger once for each dictionary field. Never keep log messages.
        let mut select = conn.prepare(&format!(
            "SELECT DISTINCT {} FROM {table}",
            strings.join(",")
        ))?;
        let mut insert = conn.prepare("INSERT OR IGNORE INTO log_strings(value) VALUES (?)")?;
        let mut rows = select.query([])?;
        while let Some(row) = rows.next()? {
            for index in 0..strings.len() {
                if let Some(value) = row.get::<_, Option<String>>(index)? {
                    insert.execute([value])?;
                }
            }
        }
    }
    let mapped = cols
        .iter()
        .map(|c| {
            if c == "request_key" {
                "g.id".to_owned()
            } else if FIELDS.contains(&c.as_str()) {
                format!("(SELECT id FROM log_strings WHERE value=s.{c})")
            } else {
                format!("s.{c}")
            }
        })
        .collect::<Vec<_>>()
        .join(",");
    let join = if table == RAW {
        ""
    } else {
        "LEFT JOIN request_log_groups g ON g.value = s.request_key"
    };
    let count = conn.execute(
        &format!(
            "INSERT INTO {target} ({}) SELECT {mapped} FROM {table} s {join}",
            cols.join(",")
        ),
        [],
    )?;
    let expected: usize =
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
    ensure!(count == expected, "row count changed while copying {table}");
    Ok(cols)
}

fn reader_view(conn: &Connection, table: &str, view: &str, cols: &[String]) -> Result<()> {
    let mut fields = Vec::new();
    for col in cols {
        if FIELDS.contains(&col.as_str()) {
            fields.push(format!(
                "(SELECT value FROM log_strings WHERE id=t.{col}) AS {col}"
            ));
            fields.push(format!("t.{col} AS {col}_ref"));
        } else if col == "request_key" {
            // Preserve the public tie break even for out-of-order inserts.
            fields.push("CASE WHEN t.is_legacy=0 THEN 'request:' || t.request_id
                ELSE (SELECT value FROM request_log_groups WHERE id=t.request_key) END AS request_key".into());
            fields.push("t.request_key AS group_id".into());
        } else {
            fields.push(format!("t.{col}"));
        }
    }
    if table == RAW {
        fields.push("t.request_group_key".into());
    }
    conn.execute_batch(&format!(
        "CREATE VIEW {view} AS SELECT {} FROM {table} t",
        fields.join(",")
    ))?;
    Ok(())
}

fn migrate(conn: &Connection) -> Result<()> {
    let tx = rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    ensure!(
        schema_version_on(&tx)? == 70,
        "expected v70 under writer lock"
    );
    let sequence: Option<i64> = tx.query_row(
        "SELECT max(seq) FROM sqlite_sequence WHERE name='forward_logs'",
        [],
        |r| r.get(0),
    )?;
    tx.execute_batch(include_str!("compact_logs/schema.sql"))?;
    tx.execute_batch(
        "INSERT INTO request_log_groups(value)
                      SELECT request_key FROM request_log_headers ORDER BY request_key",
    )?;
    let raw = copy_table(&tx, RAW)?;
    let headers = copy_table(&tx, HEADERS)?;
    copy_table(&tx, FACETS)?;

    tx.execute_batch(
        "DROP TABLE forward_logs;
        DROP TABLE request_log_attempt_facets;
        DROP TABLE request_log_headers;
        ALTER TABLE v71_forward_logs RENAME TO forward_logs;
        ALTER TABLE v71_request_log_headers RENAME TO request_log_headers;
        ALTER TABLE v71_request_log_attempt_facets RENAME TO request_log_attempt_facets;",
    )?;
    if let Some(seq) = sequence {
        tx.execute("DELETE FROM sqlite_sequence WHERE name='forward_logs'", [])?;
        tx.execute(
            "INSERT INTO sqlite_sequence(name,seq) VALUES ('forward_logs',?1)",
            [seq],
        )?;
    }
    // Reuse v65's exact Unicode whitespace test and virtual group index.
    operation_logs::ensure_v65_storage(&tx)?;
    tx.execute_batch(include_str!("compact_logs/indexes.sql"))?;
    tx.execute_batch(request_logs::REQUEST_LOG_CACHE_INDEXES)?;
    reader_view(&tx, RAW, "forward_log_text", &raw)?;
    reader_view(&tx, HEADERS, "request_log_header_text", &headers)?;
    install_triggers(&tx)?;
    tx.execute_batch(
        "ANALYZE request_log_headers;
                      ANALYZE request_log_attempt_facets;
                      INSERT INTO schema_version(version) VALUES(71);",
    )?;
    validate(&tx)?;
    sqlite_foreign_key_check(&tx)?;
    sqlite_quick_check(&tx)?;
    tx.commit()?;
    Ok(())
}

// SQL-only triggers also cover imports, direct patches, and clients with
// recursive_triggers disabled. An insert or a text patch performs one
// normalizing UPDATE. Only the integer/NULL row runs the projection trigger.
// Trigger names differ, so this does not require self-recursion.
fn install_triggers(conn: &Connection) -> Result<()> {
    let text = FIELDS
        .iter()
        .map(|c| format!("typeof(NEW.{c})='text'"))
        .collect::<Vec<_>>()
        .join(" OR ");
    let values = FIELDS
        .iter()
        .map(|c| format!("(NEW.{c})"))
        .collect::<Vec<_>>()
        .join(",");
    let assignments = FIELDS.iter().map(|c|format!(
        "{c}=CASE WHEN typeof(NEW.{c})='text' THEN (SELECT id FROM log_strings WHERE value=NEW.{c}) ELSE NEW.{c} END"
    )).collect::<Vec<_>>().join(",");
    let intern = format!(
        "INSERT INTO log_strings(value)
             WITH incoming(val) AS (VALUES {values})
             SELECT val FROM incoming WHERE typeof(val)='text'
             ON CONFLICT(value) DO NOTHING;
         UPDATE forward_logs SET {assignments} WHERE id=NEW.id;"
    );
    let refresh = include_str!("compact_logs/refresh.sql");
    let after = refresh.replace("__GROUP__", "NEW.request_group_key");
    let before = refresh.replace("__GROUP__", "OLD.request_group_key");
    let fields = FIELDS.join(",");
    let projected = request_logs::REQUEST_LOG_CACHE_UPDATE_COLUMNS;
    conn.execute_batch(&format!(
        "CREATE TRIGGER log_intern_insert AFTER INSERT ON forward_logs
            BEGIN {intern} END;
         CREATE TRIGGER log_intern_update AFTER UPDATE OF {fields} ON forward_logs
            WHEN {text} BEGIN {intern} END;
         CREATE TRIGGER log_project_update AFTER UPDATE OF {projected} ON forward_logs
            WHEN NOT ({text}) BEGIN {after} END;
         CREATE TRIGGER log_project_old AFTER UPDATE OF request_id, id ON forward_logs
            WHEN OLD.request_group_key IS NOT NEW.request_group_key BEGIN {before} END;
         CREATE TRIGGER log_project_delete AFTER DELETE ON forward_logs BEGIN {before} END;"
    ))?;
    Ok(())
}
