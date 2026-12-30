#!/usr/bin/env node
// Index experiment harness for forward_logs. Copies the recovered snapshot to
// --dest (never touches --source), measures baseline aggregate SQL, creates the
// candidate partial/covering indexes, and measures them again. Output JSON.
//
// Usage: node scripts/sql-benchmark-index.mjs --source <recovered.sqlite> --dest <index-exp.sqlite> \
//   --now 2026-12-17T07:00:00.000Z --out .artifacts/sql-benchmark/index-experiment.json

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync, statSync, existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

function must(condition, message) { if (!condition) throw new Error(message); }
function sha256(value) {
  return createHash("sha256").update(JSON.stringify(value, (_k, v) => typeof v === "bigint" ? v.toString() : v) || "null").digest("hex");
}
function chronoTime(ms) { return new Date(ms).toISOString().replace(".000Z", "+00:00"); }
function writeJson(path, value) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value, null, 2)); }

function parseCli(argv) {
  const o = { source: null, dest: null, now: "2026-12-17T07:00:00.000Z", out: null };
  for (let i = 0; i < argv.length; i++) {
    let name = argv[i]; let value;
    if (!name.startsWith("--")) throw new Error("Unexpected argument: " + name);
    const eq = name.indexOf("=");
    if (eq >= 0) { value = name.slice(eq + 1); name = name.slice(0, eq); } else { value = argv[++i]; }
    const key = name.slice(2);
    if (key === "source") o.source = value; else if (key === "dest") o.dest = value;
    else if (key === "now") o.now = value; else if (key === "out") o.out = value; else throw new Error("Unknown option " + name);
  }
  must(o.source && o.dest && o.out, "--source --dest --out are required");
  must(Number.isFinite(Date.parse(o.now)), "invalid --now");
  return o;
}

function percentile(values, p) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))];
}

function bench(db, sql, params, mode, reps) {
  const times = [];
  let rowCount = 0; let digest = null;
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    const stmt = db.prepare(sql);
    const value = mode === "all" ? stmt.all(...params) : stmt.get(...params);
    const ms = performance.now() - t0;
    times.push(Math.round(ms * 1000) / 1000);
    rowCount = mode === "all" ? value.length : 1;
    digest = sha256(value);
  }
  return { reps: times, medianMs: percentile(times, 0.5), minMs: Math.min(...times), maxMs: Math.max(...times), rows: rowCount, digest: digest };
}

function explain(db, sql, params) {
  try {
    return db.prepare("EXPLAIN QUERY PLAN " + sql).all(...params).map((row) => row.detail || JSON.stringify(row));
  } catch (error) {
    return ["ERROR: " + String(error && error.message || error)];
  }
}

function observedPragmas(db) {
  return {
    journal_mode: db.prepare("PRAGMA journal_mode").get().journal_mode,
    cache_size: db.prepare("PRAGMA cache_size").get().cache_size,
    temp_store: db.prepare("PRAGMA temp_store").get().temp_store,
    mmap_size: db.prepare("PRAGMA mmap_size").get().mmap_size
  };
}

function indexPages(db, name) {
  try { return db.prepare("SELECT COUNT(*) AS pages, COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat WHERE name = ?1").get(name); }
  catch (_) { return null; }
}

function main() {
  const args = parseCli(process.argv.slice(2));
  const source = resolve(args.source); const dest = resolve(args.dest);
  must(existsSync(source), "source missing: " + source);
  must(source.toLowerCase() !== dest.toLowerCase(), "dest must differ from source");
  rmSync(dest, { force: true });
  copyFileSync(source, dest);
  const db = new DatabaseSync(dest);
  db.exec("PRAGMA busy_timeout=5000");
  const nowMs = Date.parse(args.now);
  const d = new Date(nowMs);
  const todayUtcMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const todayStart = chronoTime(todayUtcMs);
  const weekAgo = chronoTime(nowMs - 7 * DAY_MS);
  const monthAgo = chronoTime(nowMs - 30 * DAY_MS);
  const pricedSql = "SELECT SUM(cost) FROM forward_logs WHERE cost_state IN ('priced', 'legacy_estimate') AND timestamp > ?1";
  const mergedSql = "SELECT (SELECT SUM(cost) FROM forward_logs WHERE cost_state IN ('priced', 'legacy_estimate') AND timestamp > ?1) AS today, (SELECT SUM(cost) FROM forward_logs WHERE cost_state IN ('priced', 'legacy_estimate') AND timestamp > ?2) AS week, (SELECT SUM(cost) FROM forward_logs WHERE cost_state IN ('priced', 'legacy_estimate') AND timestamp > ?3) AS month";
  const dailySql = "SELECT substr(timestamp, 1, 10) AS day, model, COALESCE(SUM(prompt_tokens + completion_tokens), 0) FROM forward_logs WHERE timestamp >= ?1 AND timestamp < ?2 AND prompt_tokens + completion_tokens > 0 GROUP BY day, model ORDER BY day ASC, model ASC";
  const dailyParams = (days) => [chronoTime(todayUtcMs - (days - 1) * DAY_MS), chronoTime(todayUtcMs + DAY_MS)];

  const out = {
    meta: {
      source: source, dest: dest, now: new Date(nowMs).toISOString(), sqliteVersion: db.prepare("SELECT sqlite_version() AS v").get().v,
      pragmas: observedPragmas(db), startedAt: new Date().toISOString()
    },
    baseline: {}, create: {}, afterUsageIndex: {}, afterDailyIndex: {}
  };
  out.baseline.fileBytes = statSync(dest).size;
  out.baseline.priced = {
    today: bench(db, pricedSql, [todayStart], "get", 5),
    week: bench(db, pricedSql, [weekAgo], "get", 5),
    month: bench(db, pricedSql, [monthAgo], "get", 5),
    merged: bench(db, mergedSql, [todayStart, weekAgo, monthAgo], "get", 5),
    planToday: explain(db, pricedSql, [todayStart]),
    planMerged: explain(db, mergedSql, [todayStart, weekAgo, monthAgo])
  };
  out.baseline.daily = {
    days7: bench(db, dailySql, dailyParams(7), "all", 3),
    days30: bench(db, dailySql, dailyParams(30), "all", 3),
    plan30: explain(db, dailySql, dailyParams(30))
  };

  // Candidate A: partial index for total_usage.
  const usageIndexSql = "CREATE INDEX idx_bench_usage_partial ON forward_logs(timestamp, cost, account_id) WHERE cost_state IN ('priced', 'legacy_estimate')";
  let t0 = performance.now();
  db.exec(usageIndexSql);
  out.create.usagePartial = { sql: usageIndexSql, elapsedMs: Math.round((performance.now() - t0) * 1000) / 1000, fileBytesAfter: statSync(dest).size, dbstat: indexPages(db, "idx_bench_usage_partial") };
  out.afterUsageIndex.priced = {
    today: bench(db, pricedSql, [todayStart], "get", 5),
    week: bench(db, pricedSql, [weekAgo], "get", 5),
    month: bench(db, pricedSql, [monthAgo], "get", 5),
    merged: bench(db, mergedSql, [todayStart, weekAgo, monthAgo], "get", 5),
    planToday: explain(db, pricedSql, [todayStart]),
    planMerged: explain(db, mergedSql, [todayStart, weekAgo, monthAgo])
  };

  // Candidate B: covering index for daily_tokens_by_model (all rows, since
  // pricing state must not affect token totals).
  const dailyIndexSql = "CREATE INDEX idx_bench_daily_tokens ON forward_logs(timestamp, model, prompt_tokens, completion_tokens)";
  t0 = performance.now();
  db.exec(dailyIndexSql);
  out.create.dailyTokens = { sql: dailyIndexSql, elapsedMs: Math.round((performance.now() - t0) * 1000) / 1000, fileBytesAfter: statSync(dest).size, dbstat: indexPages(db, "idx_bench_daily_tokens") };
  out.afterDailyIndex.daily = {
    days7: bench(db, dailySql, dailyParams(7), "all", 3),
    days30: bench(db, dailySql, dailyParams(30), "all", 3),
    plan30: explain(db, dailySql, dailyParams(30))
  };
  out.afterDailyIndex.priced = {
    today: bench(db, pricedSql, [todayStart], "get", 5),
    week: bench(db, pricedSql, [weekAgo], "get", 5),
    month: bench(db, pricedSql, [monthAgo], "get", 5),
    merged: bench(db, mergedSql, [todayStart, weekAgo, monthAgo], "get", 5)
  };
  out.checks = {
    integrity: db.prepare("PRAGMA quick_check").get().quick_check,
    pageCount: db.prepare("PRAGMA page_count").get().page_count,
    pageSize: db.prepare("PRAGMA page_size").get().page_size,
    sqliteMasterIndexes: db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_bench_%' ORDER BY name").all(),
    fileBytesFinal: statSync(dest).size
  };
  out.meta.finishedAt = new Date().toISOString();
  db.close();
  writeJson(resolve(args.out), out);
  console.log(JSON.stringify({ out: resolve(args.out), create: out.create, checks: out.checks }, null, 2));
}

main();
