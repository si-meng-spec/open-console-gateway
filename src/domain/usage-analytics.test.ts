import assert from "node:assert/strict";
import test from "node:test";
import type { UsageModelSlice, UsageSummary } from "../api/generated/dashboard-v4.ts";
import {
  USAGE_TREND_PAGE_SIZE,
  deltaPercent,
  formatBucketTick,
  formatLatency,
  formatUsagePercent,
  groupCompareUsageModels,
  groupUsageModels,
  hourWindowLabel,
  normalizeUsageQuery,
  summaryRates,
  topUsageHours,
  topUsageShare,
  trendPageCount,
  trendPageSlice,
  usageQueryKey,
  usageQueryToRoute,
} from "./usage-analytics.ts";

function summary(partial: Partial<UsageSummary> = {}): UsageSummary {
  return {
    tokens: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, requests: 0,
    successfulRequests: 0, durationSumMs: 0, durationCount: 0, activeDays: 0,
    peakTokens: 0, lowTokens: 0, peakRequests: 0, lowRequests: 0, ...partial,
  };
}

function models(entries: readonly (readonly [string, number])[]): UsageModelSlice[] {
  return entries.map(([model, tokens]) => ({ model, tokens }));
}

test("normalizes route queries, rejects incomplete selection, and builds canonical links", () => {
  assert.deepEqual(normalizeUsageQuery({}), { range: "7d", mode: "all" });
  assert.deepEqual(normalizeUsageQuery({ range: "30d", mode: "single", key: " k1 " }), { range: "30d", mode: "single", key: "k1" });
  assert.deepEqual(normalizeUsageQuery({ range: "bad", mode: "single" }), { range: "7d", mode: "all" });
  assert.deepEqual(normalizeUsageQuery({ mode: "compare", a: "k1", b: "k1" }), { range: "7d", mode: "all" });
  assert.deepEqual(normalizeUsageQuery({ mode: "compare", a: "k1", b: "k2" }), { range: "7d", mode: "compare", a: "k1", b: "k2" });
  assert.deepEqual(usageQueryToRoute({ range: "3m", mode: "compare", a: "k1", b: "k2" }), { range: "3m", mode: "compare", a: "k1", b: "k2" });
  assert.deepEqual(usageQueryToRoute({ range: "7d", mode: "all", a: "ignored" }), { range: "7d", mode: "all" });
  assert.notEqual(usageQueryKey({ range: "7d", mode: "all" }), usageQueryKey({ range: "7d", mode: "single", key: "k1" }));
});

test("derives rates and relative percent deltas with a none/flat path", () => {
  const rates = summaryRates(summary({ tokens: 1000, promptTokens: 1000, completionTokens: 0, cachedTokens: 740, requests: 10, successfulRequests: 9, durationSumMs: 5000, durationCount: 2 }));
  assert.equal(rates.hitRate, 0.74);
  assert.equal(rates.successRate, 0.9);
  assert.equal(rates.avgLatencyMs, 2500);
  assert.equal(rates.avgTokens, 100);
  assert.equal(deltaPercent(74.2, 74.0).kind, "up");
  assert.ok(Math.abs((deltaPercent(74.2, 74.0) as { percent: number }).percent - 0.27027) < 0.01);
  assert.equal(deltaPercent(1, 0).kind, "none");
  assert.equal(deltaPercent(1, null).kind, "none");
  assert.equal(deltaPercent(100.001, 100).kind, "flat");
  assert.equal(formatLatency(2500), "2.5 s");
  assert.equal(formatLatency(366.8), "367 ms");
  assert.equal(formatUsagePercent(0.7423), "74.2%");
});

test("finds usage peaks independently from the backend pricing peak split", () => {
  const hours = Array.from({ length: 24 }, () => 20);
  hours[11] = 50;
  hours[14] = 400;
  hours[16] = 50;
  assert.deepEqual(topUsageHours(hours), [14, 11, 16]);
  assert.equal(hourWindowLabel(hours), "11:00、14:00、16:00");
  const contiguous = Array.from({ length: 24 }, () => 0);
  contiguous[13] = 100;
  contiguous[14] = 100;
  contiguous[15] = 100;
  assert.equal(hourWindowLabel(contiguous), "13:00–16:00");
  assert.ok(Math.abs(topUsageShare(hours) - 500 / 920) < 1e-9);
});

test("groups models below 2 percent into one other group with bounded membership", () => {
  const raw = models([["a", 3500], ["b", 2250], ["c", 2050], ["d", 1010], ["e", 490], ["f", 340], ["g", 330], ["small-1", 100], ["small-2", 80]]);
  const groups = groupUsageModels(raw);
  assert.deepEqual(groups.map((group) => group.kind === "other" ? group.members : group.model), ["a", "b", "c", "d", "e", "f", "g", ["small-1", "small-2"]]);
  const other = groups.at(-1);
  assert.equal(other?.kind, "other");
  assert.equal(other?.tokens, 180);
  assert.ok(other && Math.abs(other.share - 0.0177) < 0.001);
  const allLarge = groupUsageModels(models([["a", 990], ["b", 10]]));
  assert.equal(allLarge.some((group) => group.kind === "other"), true); // b is 1%, grouped
  assert.equal(groupUsageModels(models([["only", 12]]))[0].kind, "model");
  assert.deepEqual(groupUsageModels([]), []);
});

test("compare grouping uses combined usage share and keeps the same other membership on both pies", () => {
  const a = models([["common", 800], ["small-a", 20]]);
  const b = models([["common", 800], ["small-b", 20]]);
  const grouped = groupCompareUsageModels(a, b);
  assert.deepEqual(grouped.otherMembers, ["small-a", "small-b"]);
  assert.equal(grouped.a.some((group) => group.kind === "other"), true);
  assert.equal(grouped.b.some((group) => group.kind === "other"), true);
  const bigA = models([["common", 9600], ["tiny", 400]]);
  const groupedA = groupCompareUsageModels(bigA, []);
  assert.equal(groupedA.a.some((group) => group.kind === "other"), false);
});

test("paginates all-Key trends at six per page", () => {
  const items = Array.from({ length: 8 }, (_, index) => index + 1);
  assert.equal(USAGE_TREND_PAGE_SIZE, 6);
  assert.equal(trendPageCount(0), 1);
  assert.equal(trendPageCount(6), 1);
  assert.equal(trendPageCount(8), 2);
  assert.deepEqual(trendPageSlice(items, 0), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(trendPageSlice(items, 1), [7, 8]);
  assert.deepEqual(trendPageSlice(items, 99), [7, 8]);
  assert.deepEqual(trendPageSlice(items, -4), [1, 2, 3, 4, 5, 6]);
});

test("formats bucket ticks in Beijing wall time, not the host timezone", () => {
  assert.equal(formatBucketTick("2026-12-16T00:00:00Z", 3600, "en-US"), "08:00");
  assert.equal(formatBucketTick("2026-12-16T00:00:00Z", 21600, "en-US"), "12/16");
});
