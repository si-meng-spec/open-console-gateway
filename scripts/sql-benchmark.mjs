#!/usr/bin/env node
// SQL benchmark harness for the Open Console Gateway log-read investigation.
//
// Usage:
//   node scripts/sql-benchmark.mjs --db <recovered.sqlite> --phase logical-baseline \
//     --now 2026-12-17T07:00:00.000Z --workers 12 --out .artifacts/sql-benchmark/logical-baseline.json
//
// The database is opened READ-ONLY by every worker. The script reads the current
// REQUEST_GROUPS CTE from crates/ocg-core/src/db/request_logs.rs instead of
// duplicating that large SQL literal. All timings are wall-clock query execution
// times measured around prepare + get/all in Node's built-in SQLite binding.
//
// This file intentionally uses string concatenation rather than JS template
// literals, keeping it easy to generate and inspect in the harness transcript.

import { DatabaseSync } from "node:sqlite";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, basename } from "node:path";
import { cpus, freemem, totalmem } from "node:os";
import { performance } from "node:perf_hooks";

const SCRIPT_URL = new URL(import.meta.url);
const HERE = fileURLToPath(SCRIPT_URL);
const REPO_ROOT = resolve(dirname(HERE), "..");
const REQUEST_LOGS_SOURCE = resolve(REPO_ROOT, "crates/ocg-core/src/db/request_logs.rs");
const UNATTRIBUTED_KEY_FILTER = "__unattributed__";
const LOGICAL_STATUSES = ["success", "error", "client_error", "streaming", "outcome_unknown", "cancelled"];
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const TZ_OFFSET_MS = 8 * HOUR_MS; // the dashboard runs in Asia/Shanghai on this machine

function must(condition, message) {
  if (!condition) throw new Error(message);
}

function sha1Short(text) {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

function jsonReplacer(_key, value) {
  return typeof value === "bigint" ? value.toString() : value;
}

function hashValue(value) {
  return createHash("sha256").update(JSON.stringify(value, jsonReplacer) || "null").digest("hex");
}

function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value, jsonReplacer));
}

function sqlLiteral(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, jsonReplacer, 2));
}

function loadRequestGroupsSql() {
  const source = readFileSync(REQUEST_LOGS_SOURCE, "utf8");
  const match = source.match(/const REQUEST_GROUPS: &str = r#"\n?([\s\S]*?)"#;/);
  must(match, "REQUEST_GROUPS literal not found in request_logs.rs");
  return "\n" + match[1].replace(/\r\n/g, "\n");
}

const REQUEST_GROUPS = loadRequestGroupsSql();
const REQUEST_SUMMARY_SELECT = "SELECT COUNT(*), COALESCE(SUM(attempt_count), 0), COALESCE(SUM(prompt_tokens), 0), COALESCE(SUM(completion_tokens), 0), COALESCE(SUM(cached_tokens), 0) FROM grouped";
const REQUEST_ITEM_SELECT = "SELECT request_key, request_id, timestamp, logical_status, http_status, model, requested_model, resolved_alias, upstream_model, attempt_count, recorded_row_count, prompt_tokens, completion_tokens, cached_tokens, duration_ms, is_legacy, client_key_id, client_key_name, provider_id, account_id, account_name, route_account_id, credential_account_id, route FROM grouped";
const REQUEST_ITEM_ORDER = "ORDER BY timestamp DESC, request_key ASC";

// ---------------------------------------------------------------------------
// Worker side. Each worker owns one read-only SQLite connection and pulls one
// task at a time from the coordinator, so workers stay busy across long and
// short queries without sharing a connection.
// ---------------------------------------------------------------------------

function executeTask(db, task) {
  const started = performance.now();
  try {
    const stmt = db.prepare(task.sql);
    const params = task.params || [];
    const value = task.mode === "get" ? stmt.get(...params) : stmt.all(...params);
    const elapsedMs = performance.now() - started;
    const result = Object.assign({}, task.meta, {
      id: task.id,
      elapsedMs: Math.round(elapsedMs * 1000) / 1000,
      status: "ok",
      rows: task.mode === "get" ? (value === undefined ? 0 : 1) : value.length,
      digest: hashValue(value === undefined ? null : value)
    });
    if (task.capture) result.captured = jsonSafe(value);
    return result;
  } catch (error) {
    return Object.assign({}, task.meta, {
      id: task.id,
      elapsedMs: Math.round((performance.now() - started) * 1000) / 1000,
      status: "error",
      rows: 0,
      error: error && error.stack ? error.stack : String(error)
    });
  }
}

function workerLoop() {
  const db = new DatabaseSync(workerData.dbPath, { readOnly: true });
  if (workerData.fast) {
    db.exec("PRAGMA mmap_size=1073741824; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY;");
  }
  parentPort.on("message", (msg) => {
    if (msg.type === "task") {
      parentPort.postMessage({ type: "result", result: executeTask(db, msg.task) });
    } else if (msg.type === "stop") {
      try { db.close(); } catch (_) {}
      parentPort.close();
    }
  });
  parentPort.postMessage({ type: "ready" });
}

// ---------------------------------------------------------------------------
// Coordinator side
// ---------------------------------------------------------------------------

function runPool(dbPath, tasks, workerCount, onProgress, fast) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (tasks.length === 0) return resolvePromise([]);
    let next = 0;
    let finishedWorkers = 0;
    let settled = false;
    const workers = [];
    const results = [];

    function fail(error) {
      if (settled) return;
      settled = true;
      for (const worker of workers) worker.terminate().catch(() => {});
      rejectPromise(error);
    }

    function dispatch(worker) {
      if (settled) return;
      if (next < tasks.length) worker.postMessage({ type: "task", task: tasks[next++] });
      else worker.postMessage({ type: "stop" });
    }

    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(SCRIPT_URL, { workerData: { dbPath, fast } });
      workers.push(worker);
      worker.on("message", (msg) => {
        if (settled) return;
        if (msg.type === "ready") {
          dispatch(worker);
        } else if (msg.type === "result") {
          results.push(msg.result);
          if (onProgress) onProgress(results, tasks.length);
          dispatch(worker);
        }
      });
      worker.on("error", (error) => fail(error));
      worker.on("exit", (code) => {
        if (settled) return;
        finishedWorkers++;
        if (finishedWorkers === workerCount) {
          if (results.length === tasks.length) {
            settled = true;
            resolvePromise(results);
          } else {
            fail(new Error("Worker exited before all tasks finished (code " + code + "), results " + results.length + "/" + tasks.length));
          }
        }
      });
    }
  });
}

function parseCli(argv) {
  const options = {
    phase: "logical-baseline",
    workers: Math.max(1, cpus().length - 4),
    now: "2026-12-17T07:00:00.000Z",
    maxCases: null,
    onlyGroup: null,
    labelRegex: null,
    fast: false,
    out: null,
    db: null
  };
  for (let i = 0; i < argv.length; i++) {
    let name = argv[i];
    let value = null;
    if (name.startsWith("--")) {
      const eq = name.indexOf("=");
      if (eq >= 0) { value = name.slice(eq + 1); name = name.slice(0, eq); }
      else { value = argv[++i]; }
    } else {
      throw new Error("Unexpected argument: " + name);
    }
    const key = name.slice(2);
    if (key === "db") options.db = value;
    else if (key === "phase") options.phase = value;
    else if (key === "workers") options.workers = Number(value);
    else if (key === "now") options.now = value;
    else if (key === "max-cases") options.maxCases = Number(value);
    else if (key === "only-group") options.onlyGroup = value;
    else if (key === "label-regex") options.labelRegex = value;
    else if (key === "fast") options.fast = value === "1" || value === "true";
    else if (key === "out") options.out = value;
    else throw new Error("Unknown option " + name);
  }
  must(options.db, "--db is required");
  must(Number.isInteger(options.workers) && options.workers > 0, "--workers must be a positive integer");
  must(Number.isFinite(Date.parse(options.now)), "--now must be a valid date/time");
  must(options.maxCases === null || (Number.isInteger(options.maxCases) && options.maxCases > 0), "--max-cases must be a positive integer");
  if (options.labelRegex !== null) options.labelRegex = new RegExp(options.labelRegex);
  return options;
}

function loadRequestGroupsSource() {
  must(REQUEST_GROUPS.includes("WITH newest AS ("), "REQUEST_GROUPS missing newest CTE");
  must(REQUEST_GROUPS.includes("    FROM forward_logs\n    GROUP BY request_group_key"), "REQUEST_GROUPS missing agg scan marker");
  must(REQUEST_GROUPS.includes("        FROM forward_logs\n    )\n    WHERE rn = 1"), "REQUEST_GROUPS missing newest scan marker");
}

function canonicalRequestQuery(q) {
  return {
    status: q.status ?? null,
    startTime: q.startTime ?? null,
    endTime: q.endTime ?? null,
    requestId: q.requestId ?? null,
    providerId: q.providerId ?? null,
    accountId: q.accountId ?? null,
    routeAccountId: q.routeAccountId ?? null,
    credentialAccountId: q.credentialAccountId ?? null,
    keyId: q.keyId ?? null,
    model: q.model ?? null,
    limit: q.limit ?? 20,
    offset: q.offset ?? 0
  };
}

function buildRequestLogWhere(q) {
  const params = [q.status ?? null, q.startTime ?? null, q.endTime ?? null];
  const predicates = [];
  function bind(value) { params.push(value); return "?" + params.length; }

  if (q.requestId != null) predicates.push("attempt.request_id = " + bind(q.requestId));
  if (q.providerId != null) predicates.push("attempt.provider_id = " + bind(q.providerId));
  if (q.accountId != null) predicates.push("attempt.account_id = " + bind(q.accountId));
  if (q.routeAccountId != null) predicates.push("attempt.route_account_id = " + bind(q.routeAccountId));
  if (q.credentialAccountId != null) predicates.push("attempt.credential_account_id = " + bind(q.credentialAccountId));
  if (q.keyId === UNATTRIBUTED_KEY_FILTER) predicates.push("attempt.client_key_id IS NULL");
  else if (q.keyId != null) predicates.push("attempt.client_key_id = " + bind(q.keyId));
  if (q.model != null) {
    const a = bind(q.model), b = bind(q.model), c = bind(q.model), d = bind(q.model);
    predicates.push("(attempt.model = " + a + " OR attempt.requested_model = " + b + " OR attempt.resolved_alias = " + c + " OR attempt.upstream_model = " + d + ")");
  }

  let whereSql = " WHERE (?1 IS NULL OR logical_status = ?1)\n            AND (?2 IS NULL OR julianday(timestamp) >= julianday(?2))\n            AND (?3 IS NULL OR julianday(timestamp) <= julianday(?3))";
  if (predicates.length) {
    whereSql += "\n            AND EXISTS (\n                SELECT 1 FROM forward_logs attempt\n                WHERE attempt.request_group_key = grouped.request_key\n                  AND " + predicates.join("\n                  AND ") + "\n            )";
  }
  return { whereSql, params };
}

function requestHasActiveFilters(q) {
  return q.status != null || q.startTime != null || q.endTime != null || q.requestId != null || q.providerId != null || q.accountId != null || q.routeAccountId != null || q.credentialAccountId != null || q.keyId != null || q.model != null;
}

function buildOptimizedRequestGroups(q) {
  if (!requestHasActiveFilters(q)) return { sql: REQUEST_GROUPS, applied: false };
  const sets = [];
  const identityPreds = [];
  if (q.requestId != null) identityPreds.push("attempt.request_id = " + sqlLiteral(q.requestId));
  if (q.providerId != null) identityPreds.push("attempt.provider_id = " + sqlLiteral(q.providerId));
  if (q.accountId != null) identityPreds.push("attempt.account_id = " + sqlLiteral(q.accountId));
  if (q.routeAccountId != null) identityPreds.push("attempt.route_account_id = " + sqlLiteral(q.routeAccountId));
  if (q.credentialAccountId != null) identityPreds.push("attempt.credential_account_id = " + sqlLiteral(q.credentialAccountId));
  if (q.keyId === UNATTRIBUTED_KEY_FILTER) identityPreds.push("attempt.client_key_id IS NULL");
  else if (q.keyId != null) identityPreds.push("attempt.client_key_id = " + sqlLiteral(q.keyId));
  if (q.model != null) {
    const lit = sqlLiteral(q.model);
    identityPreds.push("(attempt.model = " + lit + " OR attempt.requested_model = " + lit + " OR attempt.resolved_alias = " + lit + " OR attempt.upstream_model = " + lit + ")");
  }
  if (identityPreds.length) {
    sets.push("SELECT DISTINCT request_group_key FROM forward_logs AS attempt WHERE " + identityPreds.join(" AND "));
  }
  const timePreds = [];
  if (q.startTime != null) timePreds.push("julianday(timestamp) >= julianday(" + sqlLiteral(q.startTime) + ")");
  if (q.endTime != null) timePreds.push("julianday(timestamp) <= julianday(" + sqlLiteral(q.endTime) + ")");
  if (timePreds.length) sets.push("SELECT DISTINCT request_group_key FROM forward_logs WHERE " + timePreds.join(" AND "));
  if (q.status != null) {
    const statusExpr = "(CASE WHEN status = 'success' OR substr(status, 1, 8) = 'success_' THEN 'success' ELSE status END)";
    sets.push("SELECT DISTINCT request_group_key FROM forward_logs WHERE " + statusExpr + " = " + sqlLiteral(q.status));
  }
  const marker = "WITH newest AS (";
  const at = REQUEST_GROUPS.indexOf(marker);
  must(at >= 0, "CTE marker missing");
  let sql = REQUEST_GROUPS.slice(0, at) + "WITH matched AS MATERIALIZED (\n" + sets.join("\nINTERSECT\n") + "\n),\nnewest AS (" + REQUEST_GROUPS.slice(at + marker.length);
  const newestMarker = "        FROM forward_logs\n    )\n    WHERE rn = 1";
  const newestAt = sql.indexOf(newestMarker);
  must(newestAt >= 0, "newest scan marker missing");
  sql = sql.slice(0, newestAt) + "        FROM forward_logs\n        WHERE request_group_key IN (SELECT request_group_key FROM matched)\n    )\n    WHERE rn = 1" + sql.slice(newestAt + newestMarker.length);
  const aggMarker = "    FROM forward_logs\n    GROUP BY request_group_key";
  const aggAt = sql.indexOf(aggMarker);
  must(aggAt >= 0, "agg scan marker missing");
  sql = sql.slice(0, aggAt) + "    FROM forward_logs\n    WHERE request_group_key IN (SELECT request_group_key FROM matched)\n    GROUP BY request_group_key" + sql.slice(aggAt + aggMarker.length);
  return { sql, applied: true };
}

function requestLogTasks(cases, variant) {
  const tasks = [];
  const phase = variant === "optimized" ? "logical-optimized" : "logical-baseline";
  for (const c of cases) {
    const q = c.q;
    const base = variant === "optimized" ? buildOptimizedRequestGroups(q) : { sql: REQUEST_GROUPS, applied: false };
    const rg = base.sql;
    const filter = buildRequestLogWhere(q);
    const meta = {
      phase: phase,
      variant: variant,
      group: c.group,
      label: c.label,
      caseKey: c.caseKey,
      q: q,
      rewriteApplied: base.applied
    };
    const summarySql = rg + "\n" + REQUEST_SUMMARY_SELECT + filter.whereSql;
    tasks.push({
      id: phase + "|" + c.caseKey + "|summary",
      meta: Object.assign({}, meta, { part: "summary" }),
      mode: "get",
      sql: summarySql,
      params: filter.params.slice()
    });
    const limitParam = "?" + (filter.params.length + 1);
    const offsetParam = "?" + (filter.params.length + 2);
    const itemsSql = rg + "\n" + REQUEST_ITEM_SELECT + filter.whereSql + "\n" + REQUEST_ITEM_ORDER + " LIMIT " + limitParam + " OFFSET " + offsetParam;
    tasks.push({
      id: phase + "|" + c.caseKey + "|items",
      meta: Object.assign({}, meta, { part: "items" }),
      mode: "all",
      sql: itemsSql,
      params: filter.params.concat([q.limit, q.offset])
    });
  }
  return tasks;
}

function distinctRows(db, column) {
  const sql = "SELECT TRIM(" + column + ") AS value, COUNT(*) AS n FROM forward_logs WHERE " + column + " IS NOT NULL AND TRIM(" + column + ") <> '' GROUP BY TRIM(" + column + ") ORDER BY n DESC, value ASC";
  return db.prepare(sql).all().map((row) => ({ value: row.value, n: Number(row.n) }));
}

function modelValueRows(db) {
  const columns = ["model", "requested_model", "resolved_alias", "upstream_model"];
  const branches = columns.map((column) => "SELECT TRIM(" + column + ") AS value, COUNT(*) AS n FROM forward_logs WHERE " + column + " IS NOT NULL AND TRIM(" + column + ") <> '' GROUP BY TRIM(" + column + ")");
  const sql = "SELECT value, SUM(n) AS n FROM (" + branches.join(" UNION ALL ") + ") GROUP BY value ORDER BY n DESC, value ASC";
  return db.prepare(sql).all().map((row) => ({ value: row.value, n: Number(row.n) }));
}

function collectFilterDomains(db) {
  const requestIds = db.prepare("SELECT request_id AS value, COUNT(*) AS n FROM forward_logs WHERE request_id IS NOT NULL AND TRIM(request_id) <> '' GROUP BY request_id ORDER BY n DESC, value ASC LIMIT 3").all().map((row) => ({ value: row.value, n: Number(row.n) }));
  requestIds.push({ value: "__no_such_request__", n: 0 });
  return {
    status: LOGICAL_STATUSES,
    providerId: distinctRows(db, "provider_id"),
    accountId: distinctRows(db, "account_id"),
    routeAccountId: distinctRows(db, "route_account_id"),
    credentialAccountId: distinctRows(db, "credential_account_id"),
    keyId: distinctRows(db, "client_key_id"),
    model: modelValueRows(db),
    requestId: requestIds
  };
}

function makeTimeRanges(db, nowMs) {
  const iso = (ms) => new Date(ms).toISOString();
  const local = new Date(nowMs + TZ_OFFSET_MS);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const thisMonthStart = Date.UTC(year, month, 1) - TZ_OFFSET_MS;
  const lastMonthStart = Date.UTC(year, month - 1, 1) - TZ_OFFSET_MS;
  const lastMonthEnd = thisMonthStart - 1;
  const minRow = db.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', MIN(timestamp)) AS value FROM forward_logs").get();
  const minMs = Date.parse(minRow.value);
  const beforeStart = Number.isFinite(minMs) ? minMs - DAY_MS : nowMs - 120 * DAY_MS;
  const beforeEnd = Number.isFinite(minMs) ? minMs - 1 : nowMs - 100 * DAY_MS;

  return [
    { name: "all", label: "all", uiPreset: true, boundary: false, startTime: null, endTime: null },
    { name: "last24h", label: "last24h", uiPreset: true, boundary: false, startTime: iso(nowMs - DAY_MS), endTime: iso(nowMs) },
    { name: "last7d", label: "last7d", uiPreset: true, boundary: false, startTime: iso(nowMs - 7 * DAY_MS), endTime: iso(nowMs) },
    { name: "last30d", label: "last30d", uiPreset: true, boundary: false, startTime: iso(nowMs - 30 * DAY_MS), endTime: iso(nowMs) },
    { name: "thisMonth", label: "thisMonth", uiPreset: true, boundary: false, startTime: iso(thisMonthStart), endTime: iso(nowMs) },
    { name: "lastMonth", label: "lastMonth", uiPreset: true, boundary: false, startTime: iso(lastMonthStart), endTime: iso(lastMonthEnd) },
    { name: "custom", label: "custom(now-15d..now-12d)", uiPreset: true, boundary: false, startTime: iso(nowMs - 15 * DAY_MS), endTime: iso(nowMs - 12 * DAY_MS) },
    { name: "boundary-startOnly", label: "start only (now-24h)", uiPreset: false, boundary: true, startTime: iso(nowMs - DAY_MS), endTime: null },
    { name: "boundary-endOnly", label: "end only (now-24h)", uiPreset: false, boundary: true, startTime: null, endTime: iso(nowMs - DAY_MS) },
    { name: "boundary-instant", label: "start=end at hour", uiPreset: false, boundary: true, startTime: iso(Math.floor(nowMs / HOUR_MS) * HOUR_MS), endTime: iso(Math.floor(nowMs / HOUR_MS) * HOUR_MS) },
    { name: "boundary-future", label: "future (0 rows)", uiPreset: false, boundary: true, startTime: iso(nowMs + DAY_MS), endTime: iso(nowMs + 2 * DAY_MS) },
    { name: "boundary-beforeData", label: "before first row (0 rows)", uiPreset: false, boundary: true, startTime: iso(beforeStart), endTime: iso(beforeEnd) }
  ];
}

function buildLogicalCases(db, nowIso) {
  const nowMs = Date.parse(nowIso);
  must(Number.isFinite(nowMs), "invalid now");
  const domains = collectFilterDomains(db);
  const ranges = makeTimeRanges(db, nowMs);
  const cases = [];
  const seen = new Set();

  function add(group, label, q) {
    const full = canonicalRequestQuery(q);
    const raw = JSON.stringify(full);
    if (seen.has(raw)) return false;
    seen.add(raw);
    cases.push({ group: group, label: label, q: full, caseKey: sha1Short(raw) });
    return true;
  }

  for (const value of domains.status) add("single", "status=" + value, { status: value });
  for (const row of domains.providerId) add("single", "provider=" + row.value, { providerId: row.value });
  for (const row of domains.accountId) add("single", "account=" + row.value, { accountId: row.value });
  for (const row of domains.routeAccountId) add("single", "route_account=" + row.value, { routeAccountId: row.value });
  for (const row of domains.credentialAccountId) add("single", "credential_account=" + row.value, { credentialAccountId: row.value });
  for (const row of domains.keyId) add("single", "key=" + row.value, { keyId: row.value });
  add("single", "key=" + UNATTRIBUTED_KEY_FILTER, { keyId: UNATTRIBUTED_KEY_FILTER });
  for (const row of domains.model) add("single", "model=" + row.value, { model: row.value });
  for (const row of domains.requestId) add("single", "request_id=" + row.value, { requestId: row.value });

  for (const range of ranges) add("range", "range=" + range.label, { startTime: range.startTime, endTime: range.endTime });

  const rep = {
    status: "success",
    requestId: domains.requestId[0].value,
    providerId: domains.providerId[0].value,
    accountId: domains.accountId[0].value,
    routeAccountId: domains.routeAccountId[0].value,
    credentialAccountId: domains.credentialAccountId[0].value,
    keyId: domains.keyId[0].value,
    model: domains.model[0].value
  };
  const repFields = Object.keys(rep);

  for (const range of ranges.filter((r) => r.uiPreset && r.name !== "all")) {
    for (const field of repFields) {
      const q = { startTime: range.startTime, endTime: range.endTime };
      q[field] = rep[field];
      add("range-x-rep", range.label + " x " + field + "=top", q);
    }
  }

  for (let i = 0; i < repFields.length; i++) {
    for (let j = i + 1; j < repFields.length; j++) {
      const q = {};
      q[repFields[i]] = rep[repFields[i]];
      q[repFields[j]] = rep[repFields[j]];
      add("pair", "pair:" + repFields[i] + "+" + repFields[j], q);
    }
  }

  add("combined", "all-8-top-filters+all-range", Object.assign({}, rep));
  const last30 = ranges.find((r) => r.name === "last30d");
  add("combined", "all-8-top-filters+last30d", Object.assign({ startTime: last30.startTime, endTime: last30.endTime }, rep));

  const r24 = ranges.find((r) => r.name === "last24h");
  const r30 = ranges.find((r) => r.name === "last30d");
  const allRange = ranges.find((r) => r.name === "all");
  const pagingSpecs = [
    { tag: "last24h limit=1", range: r24, limit: 1, offset: 0 },
    { tag: "last24h limit=100", range: r24, limit: 100, offset: 0 },
    { tag: "last24h limit=200", range: r24, limit: 200, offset: 0 },
    { tag: "last24h limit=20 offset=19", range: r24, limit: 20, offset: 19 },
    { tag: "last24h limit=20 offset=1000", range: r24, limit: 20, offset: 1000 },
    { tag: "last24h limit=20 offset=100000", range: r24, limit: 20, offset: 100000 },
    { tag: "last24h limit=200 offset=100000", range: r24, limit: 200, offset: 100000 },
    { tag: "all limit=200", range: allRange, limit: 200, offset: 0 },
    { tag: "all limit=20 offset=100000", range: allRange, limit: 20, offset: 100000 },
    { tag: "last30d limit=200 offset=5000", range: r30, limit: 200, offset: 5000 }
  ];
  for (const p of pagingSpecs) add("pagination", "pagination: " + p.tag, { startTime: p.range.startTime, endTime: p.range.endTime, limit: p.limit, offset: p.offset });

  const groups = {};
  for (const c of cases) groups[c.group] = (groups[c.group] || 0) + 1;
  return { cases, ranges, domains, rep, groups, nowMs };
}

const FORWARD_ITEM_SELECT = "SELECT id, timestamp, model, account_id, account_name, status, http_status, route, prompt_tokens, completion_tokens, cached_tokens, cache_creation_tokens, cost, pricing_revision_id, quota_multiplier, local_adjustment_multiplier, service_tier, cost_state, error_message, request_id, attempt, error_source, error_stage, duration_ms, diagnostic_json, client_key_id, client_key_name, route_account_id, provider_id, credential_account_id, raw_cost_usd, quota_debit, effective_paid_cost_usd FROM forward_logs";
const FORWARD_SUMMARY_SELECT = "SELECT COUNT(*), COALESCE(SUM(prompt_tokens), 0), COALESCE(SUM(completion_tokens), 0), COALESCE(SUM(cached_tokens), 0), SUM(CASE WHEN cost_state IN ('priced', 'legacy_estimate') THEN cost END) FROM forward_logs";
const FORWARD_STATUS_VALUES = ["success", "error", "success_unpriced", "client_error", "outcome_unknown", "streaming", "cancelled"];
const FORWARD_SORT_FIELDS = [null, "timestamp", "attempt", "prompt_tokens", "completion_tokens", "cached_tokens", "cost", "model", "status"];

function canonicalForwardQuery(q) {
  return Object.assign(canonicalRequestQuery(q), {
    sortBy: q.sortBy ?? null,
    sortOrder: q.sortOrder ?? null
  });
}

function buildForwardLogParts(q) {
  const params = [];
  const clauses = [];
  function bind(value) { params.push(value); return "?" + params.length; }
  if (q.status != null) {
    if (q.status === "success") clauses.push("status IN ('success', 'success_unpriced')");
    else clauses.push("status = " + bind(q.status));
  }
  if (q.accountId != null) clauses.push("account_id = " + bind(q.accountId));
  if (q.providerId != null) clauses.push("provider_id = " + bind(q.providerId));
  if (q.routeAccountId != null) clauses.push("route_account_id = " + bind(q.routeAccountId));
  if (q.credentialAccountId != null) clauses.push("credential_account_id = " + bind(q.credentialAccountId));
  if (q.model != null) {
    const a = bind(q.model), b = bind(q.model), c = bind(q.model), d = bind(q.model);
    clauses.push("(model = " + a + " OR requested_model = " + b + " OR resolved_alias = " + c + " OR upstream_model = " + d + ")");
  }
  if (q.requestId != null) clauses.push("request_id = " + bind(q.requestId));
  if (q.startTime != null) clauses.push("julianday(timestamp) >= julianday(" + bind(q.startTime) + ")");
  if (q.endTime != null) clauses.push("julianday(timestamp) <= julianday(" + bind(q.endTime) + ")");
  if (q.keyId === UNATTRIBUTED_KEY_FILTER) clauses.push("client_key_id IS NULL");
  else if (q.keyId != null) clauses.push("client_key_id = " + bind(q.keyId));
  const filterSql = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  const sortField = q.sortBy ?? "id";
  must(q.sortBy == null || ["timestamp", "attempt", "prompt_tokens", "completion_tokens", "cached_tokens", "cost", "model", "status"].includes(q.sortBy), "invalid sort_by in test case");
  const direction = q.sortOrder === "asc" ? "ASC" : "DESC";
  const orderSql = "ORDER BY " + sortField + " " + direction + ", id DESC";
  return { filterSql, params, orderSql };
}

function forwardLogTasks(cases) {
  const tasks = [];
  for (const c of cases) {
    const q = c.q;
    const parts = buildForwardLogParts(q);
    const baseMeta = {
      phase: "rowlogs-baseline",
      variant: "baseline",
      group: c.group,
      label: c.label,
      caseKey: c.caseKey,
      q: q,
      rewriteApplied: false
    };
    tasks.push({
      id: "rowlogs-baseline|" + c.caseKey + "|summary",
      meta: Object.assign({}, baseMeta, { part: "summary" }),
      mode: "get",
      sql: FORWARD_SUMMARY_SELECT + parts.filterSql,
      params: parts.params.slice()
    });
    const itemParams = parts.params.concat([q.limit, q.offset]);
    tasks.push({
      id: "rowlogs-baseline|" + c.caseKey + "|items",
      meta: Object.assign({}, baseMeta, { part: "items" }),
      mode: "all",
      sql: FORWARD_ITEM_SELECT + parts.filterSql + " " + parts.orderSql + " LIMIT ?" + (itemParams.length - 1) + " OFFSET ?" + itemParams.length,
      params: itemParams
    });
  }
  return tasks;
}

function buildForwardLogCases(db, nowIso) {
  const nowMs = Date.parse(nowIso);
  must(Number.isFinite(nowMs), "invalid now");
  const domains = collectFilterDomains(db);
  const ranges = makeTimeRanges(db, nowMs);
  const cases = [];
  const seen = new Set();
  function add(group, label, q) {
    const full = canonicalForwardQuery(q);
    const raw = JSON.stringify(full);
    if (seen.has(raw)) return false;
    seen.add(raw);
    cases.push({ group: group, label: label, q: full, caseKey: sha1Short(raw) });
    return true;
  }
  for (const value of FORWARD_STATUS_VALUES) add("single", "status=" + value, { status: value });
  for (const row of domains.providerId) add("single", "provider=" + row.value, { providerId: row.value });
  for (const row of domains.accountId) add("single", "account=" + row.value, { accountId: row.value });
  for (const row of domains.routeAccountId) add("single", "route_account=" + row.value, { routeAccountId: row.value });
  for (const row of domains.credentialAccountId) add("single", "credential_account=" + row.value, { credentialAccountId: row.value });
  for (const row of domains.keyId) add("single", "key=" + row.value, { keyId: row.value });
  add("single", "key=" + UNATTRIBUTED_KEY_FILTER, { keyId: UNATTRIBUTED_KEY_FILTER });
  for (const row of domains.model) add("single", "model=" + row.value, { model: row.value });
  for (const row of domains.requestId) add("single", "request_id=" + row.value, { requestId: row.value });
  for (const range of ranges) add("range", "range=" + range.label, { startTime: range.startTime, endTime: range.endTime });
  const rep = {
    status: "success",
    requestId: domains.requestId[0].value,
    providerId: domains.providerId[0].value,
    accountId: domains.accountId[0].value,
    routeAccountId: domains.routeAccountId[0].value,
    credentialAccountId: domains.credentialAccountId[0].value,
    keyId: domains.keyId[0].value,
    model: domains.model[0].value
  };
  const repFields = Object.keys(rep);
  for (const range of ranges.filter((r) => r.uiPreset && r.name !== "all")) {
    for (const field of repFields) {
      const q = { startTime: range.startTime, endTime: range.endTime };
      q[field] = rep[field];
      add("range-x-rep", range.label + " x " + field + "=top", q);
    }
  }
  for (let i = 0; i < repFields.length; i++) {
    for (let j = i + 1; j < repFields.length; j++) {
      const q = {};
      q[repFields[i]] = rep[repFields[i]];
      q[repFields[j]] = rep[repFields[j]];
      add("pair", "pair:" + repFields[i] + "+" + repFields[j], q);
    }
  }
  add("combined", "all-8-top-filters+all-range", Object.assign({}, rep));
  const last30 = ranges.find((r) => r.name === "last30d");
  add("combined", "all-8-top-filters+last30d", Object.assign({ startTime: last30.startTime, endTime: last30.endTime }, rep));
  for (const sortBy of FORWARD_SORT_FIELDS) {
    add("sort", "sort_by=" + (sortBy ?? "id") + " default-order", { sortBy: sortBy, sortOrder: null });
    for (const sortOrder of ["asc", "desc"]) add("sort", "sort_by=" + (sortBy ?? "id") + " order=" + sortOrder, { sortBy: sortBy, sortOrder: sortOrder });
  }
  const r24 = ranges.find((r) => r.name === "last24h");
  const r30 = ranges.find((r) => r.name === "last30d");
  const allRange = ranges.find((r) => r.name === "all");
  const pagingSpecs = [
    { tag: "last24h limit=1", range: r24, limit: 1, offset: 0 },
    { tag: "last24h limit=100", range: r24, limit: 100, offset: 0 },
    { tag: "last24h limit=200", range: r24, limit: 200, offset: 0 },
    { tag: "last24h limit=20 offset=19", range: r24, limit: 20, offset: 19 },
    { tag: "last24h limit=20 offset=1000", range: r24, limit: 20, offset: 1000 },
    { tag: "last24h limit=20 offset=100000", range: r24, limit: 20, offset: 100000 },
    { tag: "last24h limit=200 offset=100000", range: r24, limit: 200, offset: 100000 },
    { tag: "all limit=200", range: allRange, limit: 200, offset: 0 },
    { tag: "all limit=20 offset=100000", range: allRange, limit: 20, offset: 100000 },
    { tag: "last30d limit=200 offset=5000", range: r30, limit: 200, offset: 5000 }
  ];
  for (const p of pagingSpecs) add("pagination", "pagination: " + p.tag, { startTime: p.range.startTime, endTime: p.range.endTime, limit: p.limit, offset: p.offset });
  const groups = {};
  for (const c of cases) groups[c.group] = (groups[c.group] || 0) + 1;
  return { cases, groups, domains, rep };
}

function chronoTime(ms) {
  return new Date(ms).toISOString().replace(".000Z", "+00:00");
}

function aggregateTasks(db, nowIso) {
  const nowMs = Date.parse(nowIso);
  const nowDate = new Date(nowMs);
  const todayUtcMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  const tasks = [];
  const groups = {};

  function add(group, label, sql, params, mode, part) {
    const id = "aggregates|" + group + "|" + label + (part ? "|" + part : "");
    tasks.push({
      id: id,
      mode: mode || "get",
      sql: sql,
      params: params || [],
      meta: { phase: "aggregates", variant: "baseline", group: group, label: label, part: part || "result", caseKey: sha1Short(id), q: null }
    });
    groups[group] = (groups[group] || 0) + 1;
  }

  // total_usage(): three sequential calls, reproduced as three separately
  // timed queries. The caller elapsed is the serial sum (see report).
  const todayStart = chronoTime(todayUtcMs);
  const weekAgo = chronoTime(nowMs - 7 * DAY_MS);
  const monthAgo = chronoTime(nowMs - 30 * DAY_MS);
  const pricedSql = "SELECT SUM(cost) FROM forward_logs WHERE cost_state IN ('priced', 'legacy_estimate') AND timestamp > ?1";
  add("total-usage", "today", pricedSql, [todayStart], "get", "part");
  add("total-usage", "week", pricedSql, [weekAgo], "get", "part");
  add("total-usage", "month", pricedSql, [monthAgo], "get", "part");
  const mergedSql = "SELECT (SELECT SUM(cost) FROM forward_logs WHERE cost_state IN ('priced', 'legacy_estimate') AND timestamp > ?1) AS today, (SELECT SUM(cost) FROM forward_logs WHERE cost_state IN ('priced', 'legacy_estimate') AND timestamp > ?2) AS week, (SELECT SUM(cost) FROM forward_logs WHERE cost_state IN ('priced', 'legacy_estimate') AND timestamp > ?3) AS month";
  add("total-usage-merged", "three-windows-one-select", mergedSql, [todayStart, weekAgo, monthAgo], "get", "result");

  // daily_tokens_by_model(days): full UTC-day half-open bounds.
  const dailySql = "SELECT substr(timestamp, 1, 10) AS day, model, COALESCE(SUM(prompt_tokens + completion_tokens), 0) FROM forward_logs WHERE timestamp >= ?1 AND timestamp < ?2 AND prompt_tokens + completion_tokens > 0 GROUP BY day, model ORDER BY day ASC, model ASC";
  for (const days of [1, 2, 3, 7, 14, 30, 60, 90, 180, 365, 10000]) {
    const startUtcMs = todayUtcMs - (days - 1) * DAY_MS;
    const endUtcMs = todayUtcMs + DAY_MS;
    add("daily-tokens", "days=" + days, dailySql, [chronoTime(startUtcMs), chronoTime(endUtcMs)], "all", "result");
  }

  const domains = collectFilterDomains(db);
  const accountIds = domains.accountId.map((x) => x.value);
  // account_has_local_activity_since(account, since)
  const activitySql = "SELECT EXISTS(SELECT 1 FROM forward_logs WHERE account_id = ?1 AND status IN ('success', 'success_no_usage', 'success_unpriced') AND cost_state IN ('priced', 'legacy_estimate', 'unpriced', 'usage_missing', 'unknown') AND julianday(timestamp) >= julianday(?2) LIMIT 1)";
  const sincePoints = [
    ["24h", chronoTime(nowMs - DAY_MS)],
    ["7d", chronoTime(nowMs - 7 * DAY_MS)],
    ["30d", chronoTime(nowMs - 30 * DAY_MS)],
    ["epoch", "1970-01-01T00:00:00+00:00"]
  ];
  for (let i = 0; i < accountIds.length; i++) {
    for (const point of sincePoints) add("activity", "account=" + accountIds[i] + " since=" + point[0], activitySql, [accountIds[i], point[1]], "get", "result");
  }

  // query_request_attempts_on(request_key)
  const attemptSelect = "SELECT id, timestamp, model, account_id, account_name, status, http_status, route, prompt_tokens, completion_tokens, cached_tokens, cache_creation_tokens, cost, pricing_revision_id, quota_multiplier, local_adjustment_multiplier, service_tier, cost_state, error_message, request_id, attempt, error_source, error_stage, duration_ms, diagnostic_json, client_key_id, client_key_name, route_account_id, provider_id, credential_account_id, raw_cost_usd, quota_debit, effective_paid_cost_usd, requested_model, resolved_alias, upstream_model, native_cost_value, native_cost_unit, native_cost_currency FROM forward_logs";
  const attemptSql = attemptSelect + " WHERE request_group_key = ?1 ORDER BY COALESCE(attempt, -1) ASC, id ASC";
  const requestIds = domains.requestId.map((x) => x.value);
  for (const requestId of requestIds) add("request-attempts", "request=" + requestId, attemptSql, ["request:" + requestId], "all", "result");

  // query_forward_log_native_attributions(ids): the production function
  // prepares one lookup and runs it once per page id. We model the 20 ids of
  // the default newest page as 20 separately timed point lookups, then report
  // their serial sum as the batch latency.
  const newestIds = db.prepare("SELECT id FROM forward_logs ORDER BY id DESC LIMIT 20").all().map((row) => Number(row.id));
  const attributionBatchSql = "SELECT id, requested_model, resolved_alias, upstream_model, native_cost_value, native_cost_unit, native_cost_currency FROM forward_logs WHERE id = ?1";
  for (let i = 0; i < newestIds.length; i++) add("native-attribution-batch", "id[index=" + i + "]", attributionBatchSql, [newestIds[i]], "get", "point");
  const singleAttributionSql = "SELECT requested_model, resolved_alias, upstream_model, native_cost_value, native_cost_unit, native_cost_currency FROM forward_logs WHERE id = ?1";
  add("native-attribution-single", "id[newest]", singleAttributionSql, [newestIds[0]], "get", "result");

  // The two observability filter-list queries.
  add("lists", "forward-log-models", "SELECT DISTINCT model FROM forward_logs ORDER BY model ASC", [], "all", "result");
  add("lists", "forward-log-keys", "SELECT client_key_id, COALESCE((SELECT f2.client_key_name FROM forward_logs f2 WHERE f2.client_key_id = f.client_key_id AND f2.client_key_name IS NOT NULL ORDER BY f2.rowid DESC LIMIT 1), '') FROM forward_logs f WHERE client_key_id IS NOT NULL GROUP BY client_key_id ORDER BY 2 ASC, client_key_id ASC", [], "all", "result");

  // All forward_logs SQL statements inside the legacy v22 fixed/month window
  // helpers (no live caller, kept for upgrade compatibility). We run the read
  // aggregates against every account. Their price-state predicates match no
  // rows in this snapshot; the cost is still measured.
  const minSql = "SELECT MIN(timestamp) FROM forward_logs WHERE account_id = ?1 AND cost_state IN ('priced', 'legacy_estimate')";
  const sinceSql = "SELECT COALESCE(SUM(cost), 0) FROM forward_logs WHERE account_id = ?1 AND cost_state IN ('priced', 'legacy_estimate') AND timestamp >= ?2";
  for (const accountId of accountIds) {
    add("legacy-window", "min:" + accountId, minSql, [accountId], "get", "min");
    add("legacy-window", "sum-7d:" + accountId, sinceSql, [accountId, weekAgo], "get", "sum");
    add("legacy-window", "sum-month:" + accountId, sinceSql, [accountId, monthAgo], "get", "sum");
  }

  return { tasks, groups };
}

function summarizeResults(results) {
  const byPhase = {};
  for (const r of results) {
    const key = r.phase || "unknown";
    if (!byPhase[key]) byPhase[key] = { total: 0, errors: 0, elapsedMs: 0 };
    byPhase[key].total++;
    if (r.status === "error") byPhase[key].errors++;
    byPhase[key].elapsedMs += r.elapsedMs || 0;
  }
  for (const key of Object.keys(byPhase)) byPhase[key].elapsedMs = Math.round(byPhase[key].elapsedMs);
  return byPhase;
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  loadRequestGroupsSource();
  const dbPath = resolve(args.db);
  must(existsSync(dbPath), "Database not found: " + dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const sqliteVersion = db.prepare("SELECT sqlite_version() AS v").get().v;
  const meta = {
    phase: args.phase,
    dbPath: dbPath,
    dbFile: basename(dbPath),
    now: new Date(Date.parse(args.now)).toISOString(),
    workers: args.workers,
    sqliteVersion: sqliteVersion,
    nodeVersion: process.version,
    cpus: cpus().length,
    totalMemBytes: totalmem(),
    freeMemBytesAtStart: freemem(),
    fast: args.fast,
    pragmas: args.fast
      ? { mmap_size: 1073741824, cache_size: -65536, temp_store: "MEMORY" }
      : { mmap_size: 0, cache_size: -2000, temp_store: "DEFAULT" },
    readOnlyConnections: true,
    startedAt: new Date().toISOString(),
    complete: false
  };

  if (args.phase === "logical-baseline" || args.phase === "logical-optimized") {
    const nowIso = new Date(Date.parse(args.now)).toISOString();
    const plan = buildLogicalCases(db, nowIso);
    if (args.onlyGroup !== null) {
      const allowed = new Set(args.onlyGroup.split(","));
      plan.cases = plan.cases.filter((c) => allowed.has(c.group));
    }
    if (args.labelRegex !== null) plan.cases = plan.cases.filter((c) => args.labelRegex.test(c.label));
    if (args.maxCases !== null) plan.cases = plan.cases.slice(0, args.maxCases);
    const variant = args.phase === "logical-baseline" ? "baseline" : "optimized";
    const tasks = requestLogTasks(plan.cases, variant);
    meta.caseCount = plan.cases.length;
    meta.taskCount = tasks.length;
    meta.caseGroups = plan.groups;
    meta.timeRanges = plan.ranges;
    meta.rep = plan.rep;
    meta.domains = {
      status: plan.domains.status,
      providerId: plan.domains.providerId.map((x) => x.value),
      accountId: plan.domains.accountId.map((x) => x.value),
      routeAccountId: plan.domains.routeAccountId.map((x) => x.value),
      credentialAccountId: plan.domains.credentialAccountId.map((x) => x.value),
      keyId: plan.domains.keyId.map((x) => x.value),
      model: plan.domains.model.map((x) => x.value),
      requestId: plan.domains.requestId.map((x) => x.value)
    };
    meta.notes = "All HTTP-equivalent filter values for the snapshot are enumerated for every filter family. Time coverage: 7 UI presets + 5 boundary ranges. Cross coverage: every UI preset x top value for 8 families; all 28 pairs of the 8 representative filters; all filters together; pagination boundaries. limit=20/offset=0 is the UI default.";
    console.log("Planning " + args.phase + ": " + plan.cases.length + " cases, " + tasks.length + " SQL tasks, groups=" + JSON.stringify(plan.groups));
    if (args.out) {
      writeJson(args.out, { meta: Object.assign({}, meta, { complete: false }), results: [] });
    }
    const results = await runPool(dbPath, tasks, args.workers, (partial) => {
      if (args.out && (partial.length % 20 === 5)) {
        writeJson(args.out, { meta: Object.assign({}, meta, { complete: false }), results: partial.slice() });
      }
    }, args.fast);
    meta.finishedAt = new Date().toISOString();
    meta.complete = true;
    meta.summary = summarizeResults(results);
    meta.freeMemBytesAtEnd = freemem();
    const output = { meta: meta, results: results.slice().sort((a, b) => a.id.localeCompare(b.id)) };
    if (args.out) writeJson(args.out, output);
    console.log(JSON.stringify({ phase: args.phase, cases: plan.cases.length, tasks: tasks.length, summary: meta.summary, out: args.out }, null, 2));
    const errors = results.filter((r) => r.status === "error");
    if (errors.length) {
      console.error("ERRORS: " + errors.length + "; first=" + JSON.stringify(errors[0]).slice(0, 1000));
      process.exitCode = 1;
    }
    db.close();
    return;
  }

  if (args.phase === "rowlogs-baseline") {
    const nowIso = new Date(Date.parse(args.now)).toISOString();
    const plan = buildForwardLogCases(db, nowIso);
    if (args.onlyGroup !== null) {
      const allowed = new Set(args.onlyGroup.split(","));
      plan.cases = plan.cases.filter((c) => allowed.has(c.group));
    }
    if (args.labelRegex !== null) plan.cases = plan.cases.filter((c) => args.labelRegex.test(c.label));
    if (args.maxCases !== null) plan.cases = plan.cases.slice(0, args.maxCases);
    const tasks = forwardLogTasks(plan.cases);
    meta.caseCount = plan.cases.length;
    meta.taskCount = tasks.length;
    meta.caseGroups = plan.groups;
    meta.rep = plan.rep;
    meta.notes = "V3 row-level forward_logs: all distinct values in model/requested_model/resolved_alias/upstream_model for model filter, all distinct provider/account/route/credential/key values plus unattributed sentinel, all stored statuses plus success_unpriced/cancelled, all UI time presets + 5 boundaries, 6 UI presets x 8 representative filter families, all 28 representative pairs, all sort_by whitelist values in default/asc/desc orders, pagination boundaries. limit=20, offset=0 default.";
    console.log("Planning rowlogs-baseline: " + plan.cases.length + " cases, " + tasks.length + " SQL tasks, groups=" + JSON.stringify(plan.groups));
    if (args.out) writeJson(args.out, { meta: Object.assign({}, meta, { complete: false }), results: [] });
    const results = await runPool(dbPath, tasks, args.workers, (partial) => {
      if (args.out && (partial.length % 20 === 5)) writeJson(args.out, { meta: Object.assign({}, meta, { complete: false }), results: partial.slice() });
    }, args.fast);
    meta.finishedAt = new Date().toISOString();
    meta.complete = true;
    meta.summary = summarizeResults(results);
    meta.freeMemBytesAtEnd = freemem();
    if (args.out) writeJson(args.out, { meta: meta, results: results.slice().sort((a, b) => a.id.localeCompare(b.id)) });
    console.log(JSON.stringify({ phase: args.phase, cases: plan.cases.length, tasks: tasks.length, summary: meta.summary, out: args.out }, null, 2));
    const errors = results.filter((r) => r.status === "error");
    if (errors.length) {
      console.error("ERRORS: " + errors.length + "; first=" + JSON.stringify(errors[0]).slice(0, 1000));
      process.exitCode = 1;
    }
    db.close();
    return;
  }

  if (args.phase === "aggregates") {
    const nowIso = new Date(Date.parse(args.now)).toISOString();
    const plan = aggregateTasks(db, nowIso);
    let tasks = plan.tasks;
    if (args.onlyGroup !== null) {
      const allowed = new Set(args.onlyGroup.split(","));
      tasks = tasks.filter((t) => allowed.has(t.meta.group));
    }
    if (args.labelRegex !== null) tasks = tasks.filter((t) => args.labelRegex.test(t.meta.label));
    if (args.maxCases !== null) tasks = tasks.slice(0, args.maxCases);
    meta.caseCount = tasks.length;
    meta.taskCount = tasks.length;
    meta.caseGroups = plan.groups;
    meta.notes = "Aggregate/auxiliary forward_logs reads: total_usage (3 queries), merged total_usage, daily_tokens_by_model days=1..10000, account_has_local_activity_since for every account x 4 since points, query_request_attempts_on for 3 populated + 1 missing request id, native attribution batch of 20 point lookups + single lookup, forward-log model/key lists, and legacy account-window min/sum SQL for every account. Timings are individual queries; sequence latency is reported as the serial sum.";
    console.log("Planning aggregates: " + tasks.length + " SQL tasks, groups=" + JSON.stringify(plan.groups));
    if (args.out) writeJson(args.out, { meta: Object.assign({}, meta, { complete: false }), results: [] });
    const results = await runPool(dbPath, tasks, args.workers, (partial) => {
      if (args.out && (partial.length % 20 === 5)) writeJson(args.out, { meta: Object.assign({}, meta, { complete: false }), results: partial.slice() });
    }, args.fast);
    meta.finishedAt = new Date().toISOString();
    meta.complete = true;
    meta.summary = summarizeResults(results);
    meta.freeMemBytesAtEnd = freemem();
    if (args.out) writeJson(args.out, { meta: meta, results: results.slice().sort((a, b) => a.id.localeCompare(b.id)) });
    console.log(JSON.stringify({ phase: args.phase, cases: tasks.length, tasks: tasks.length, summary: meta.summary, out: args.out }, null, 2));
    const errors = results.filter((r) => r.status === "error");
    if (errors.length) {
      console.error("ERRORS: " + errors.length + "; first=" + JSON.stringify(errors[0]).slice(0, 1000));
      process.exitCode = 1;
    }
    db.close();
    return;
  }

  throw new Error("Unknown phase: " + args.phase);
}

if (!isMainThread) {
  workerLoop();
} else {
  await main().catch((error) => {
    console.error(error && error.stack ? error.stack : String(error));
    process.exitCode = 1;
  });
}
