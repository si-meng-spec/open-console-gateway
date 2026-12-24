import type { UsageKey, UsageMode, UsageModelSlice, UsagePage, UsageRange, UsageSummary } from "../api/generated/dashboard-v4.ts";
import type { MessageKey } from "../i18n/index.ts";

export const USAGE_TREND_PAGE_SIZE = 6;
export const USAGE_UNATTRIBUTED_KEY_ID = "__ocg_unattributed__";

export const USAGE_RANGE_ORDER = ["24h", "3d", "7d", "30d", "3m", "all"] as const satisfies readonly UsageRange[];

export const USAGE_RANGE_LABEL_KEYS = {
  "24h": "24 小时",
  "3d": "3 天",
  "7d": "7 天",
  "30d": "30 天",
  "3m": "3 个月",
  all: "全部",
} as const satisfies Record<UsageRange, MessageKey>;

export const USAGE_RANGE_SUB_KEYS = {
  "24h": "近 24 小时 · 每小时",
  "3d": "近 3 天 · 每 3 小时",
  "7d": "近 7 天 · 每 6 小时",
  "30d": "近 30 天 · 每日",
  "3m": "近 3 个月 · 每周",
  all: "全部历史 · 自适应分桶",
} as const satisfies Record<UsageRange, MessageKey>;

export const USAGE_MODE_ORDER = ["all", "single", "compare"] as const satisfies readonly UsageMode[];

export const USAGE_MODE_LABEL_KEYS = {
  all: "全部 Key",
  single: "单个 Key",
  compare: "对比两个 Key",
} as const satisfies Record<UsageMode, MessageKey>;

export interface UsageQueryState {
  range: UsageRange;
  mode: UsageMode;
  key?: string;
  a?: string;
  b?: string;
}

function queryText(value: unknown): string {
  if (Array.isArray(value)) return queryText(value[0]);
  return typeof value === "string" ? value.trim() : "";
}

/** Normalize an arbitrary route query; incomplete selection falls back to all Keys. */
export function normalizeUsageQuery(raw: Record<string, unknown>): UsageQueryState {
  const requestedRange = queryText(raw.range);
  const range = (USAGE_RANGE_ORDER as readonly string[]).includes(requestedRange)
    ? requestedRange as UsageRange
    : "7d";
  const requestedMode = queryText(raw.mode);
  const mode: UsageMode = requestedMode === "single" || requestedMode === "compare" ? requestedMode : "all";
  if (mode === "single") {
    const key = queryText(raw.key);
    if (key) return { range, mode, key };
    return { range, mode: "all" };
  }
  if (mode === "compare") {
    const a = queryText(raw.a);
    const b = queryText(raw.b);
    if (a && b && a !== b) return { range, mode, a, b };
    return { range, mode: "all" };
  }
  return { range, mode: "all" };
}

/** Route query for the canonical Usage page state. */
export function usageQueryToRoute(query: UsageQueryState): Record<string, string> {
  const route: Record<string, string> = { range: query.range, mode: query.mode };
  if (query.mode === "single" && query.key) route.key = query.key;
  if (query.mode === "compare" && query.a && query.b) { route.a = query.a; route.b = query.b; }
  return route;
}

/** Stable identity for a normalized query; used to guard stale store snapshots. */
export function usageQueryKey(query: UsageQueryState): string {
  const route = usageQueryToRoute(query);
  return JSON.stringify([route.range, route.mode, route.key ?? "", route.a ?? "", route.b ?? ""]);
}

export interface UsageRates {
  hitRate: number;
  successRate: number;
  avgLatencyMs: number | null;
  avgTokens: number;
}

export function summaryRates(summary: UsageSummary): UsageRates {
  return {
    hitRate: summary.promptTokens > 0 ? summary.cachedTokens / summary.promptTokens : 0,
    successRate: summary.requests > 0 ? summary.successfulRequests / summary.requests : 0,
    avgLatencyMs: summary.durationCount > 0 ? summary.durationSumMs / summary.durationCount : null,
    avgTokens: summary.requests > 0 ? summary.tokens / summary.requests : 0,
  };
}

export type UsageDelta =
  | { kind: "none" }
  | { kind: "flat" }
  | { kind: "up" | "down"; percent: number };

/** Relative period change in percent; none when there is no baseline. */
export function deltaPercent(current: number, previous: number | null | undefined): UsageDelta {
  if (previous === null || previous === undefined || previous === 0) return { kind: "none" };
  const percent = (current - previous) / previous * 100;
  if (Math.abs(percent) < 0.05) return { kind: "flat" };
  return { kind: percent > 0 ? "up" : "down", percent };
}

export function formatUsagePercent(ratio: number, digits: number = 1): string {
  if (!Number.isFinite(ratio)) return "—";
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** Top three used hours, highest usage first; ties prefer the earlier hour. */
export function topUsageHours(hours: readonly number[]): number[] {
  return hours
    .map((tokens, hour) => ({ tokens, hour }))
    .sort((a, b) => b.tokens - a.tokens || a.hour - b.hour)
    .slice(0, 3)
    .map(({ hour }) => hour);
}

/** e.g. 13:00–16:00 when contiguous, otherwise comma separated hours. */
export function hourWindowLabel(hours: readonly number[], separator: string = "、"): string {
  const sorted = topUsageHours(hours).slice().sort((a, b) => a - b);
  const contiguous = sorted.every((hour, index) => index === 0 || hour === sorted[index - 1] + 1);
  if (contiguous && sorted.length > 0) {
    return `${padHour(sorted[0])}:00–${padHour((sorted[2] + 1) % 24)}:00`;
  }
  return sorted.map((hour) => `${padHour(hour)}:00`).join(separator);
}

export function topUsageShare(hours: readonly number[]): number {
  const total = hours.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return 0;
  return topUsageHours(hours).reduce((sum, hour) => sum + (hours[hour] ?? 0), 0) / total;
}

function padHour(hour: number): string { return String(hour).padStart(2, "0"); }

export interface UsageModelGroup {
  key: string;
  kind: "model" | "other";
  model?: string;
  members: string[];
  tokens: number;
  share: number;
}

function sortedModelSlices(models: readonly UsageModelSlice[]): UsageModelSlice[] {
  return [...models].filter((item) => item.tokens > 0).sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
}

/** Group models below 2% total usage into one semantic "other" group. */
export function groupUsageModels(models: readonly UsageModelSlice[]): UsageModelGroup[] {
  const sorted = sortedModelSlices(models);
  const total = sorted.reduce((sum, item) => sum + item.tokens, 0);
  if (total <= 0) return [];
  const small = sorted.filter((item) => item.tokens / total < 0.02);
  const big = sorted.filter((item) => item.tokens / total >= 0.02);
  const regular = (item: UsageModelSlice): UsageModelGroup => ({ key: item.model, kind: "model", model: item.model, members: [item.model], tokens: item.tokens, share: item.tokens / total });
  if (small.length === 0 || big.length === 0) return sorted.map(regular);
  const members = small.map((item) => item.model).sort((a, b) => {
    const at = sorted.find((item) => item.model === a)?.tokens ?? 0;
    const bt = sorted.find((item) => item.model === b)?.tokens ?? 0;
    return bt - at || a.localeCompare(b);
  });
  const otherTokens = small.reduce((sum, item) => sum + item.tokens, 0);
  return [
    ...big.map(regular),
    { key: "__other__", kind: "other", members, tokens: otherTokens, share: otherTokens / total },
  ];
}

export interface UsageCompareModelGroups {
  a: UsageModelGroup[];
  b: UsageModelGroup[];
  otherMembers: string[];
}

/** Compare pies share one "other" membership, selected by the combined usage share. */
export function groupCompareUsageModels(a: readonly UsageModelSlice[], b: readonly UsageModelSlice[]): UsageCompareModelGroups {
  const tokensA = new Map(a.map((item) => [item.model, item.tokens]));
  const tokensB = new Map(b.map((item) => [item.model, item.tokens]));
  const names = new Set([...tokensA.keys(), ...tokensB.keys()]);
  const combined = [...names].map((model) => ({ model, tokens: (tokensA.get(model) ?? 0) + (tokensB.get(model) ?? 0) }));
  const totalCombined = combined.reduce((sum, item) => sum + item.tokens, 0);
  const small = combined.filter((item) => totalCombined > 0 && item.tokens / totalCombined < 0.02).sort((x, y) => y.tokens - x.tokens || x.model.localeCompare(y.model));
  const smallSet = new Set(small.map((item) => item.model));
  const otherMembers = small.map((item) => item.model);
  const makeSide = (models: readonly UsageModelSlice[]): UsageModelGroup[] => {
    const sorted = sortedModelSlices(models);
    const total = sorted.reduce((sum, item) => sum + item.tokens, 0);
    if (total <= 0) return [];
    const big: UsageModelGroup[] = sorted.filter((item) => !smallSet.has(item.model)).map((item) => ({ key: item.model, kind: "model" as const, model: item.model, members: [item.model], tokens: item.tokens, share: item.tokens / total }));
    const otherTokens = sorted.filter((item) => smallSet.has(item.model)).reduce((sum, item) => sum + item.tokens, 0);
    if (otherTokens > 0) big.push({ key: "__other__", kind: "other", members: otherMembers, tokens: otherTokens, share: otherTokens / total });
    return big;
  };
  return { a: makeSide(a), b: makeSide(b), otherMembers };
}

export function trendPageCount(keyCount: number): number {
  return Math.max(1, Math.ceil(keyCount / USAGE_TREND_PAGE_SIZE));
}

export function trendPageSlice<T>(items: readonly T[], page: number): T[] {
  const safe = Math.max(0, Math.min(trendPageCount(items.length) - 1, page));
  return items.slice(safe * USAGE_TREND_PAGE_SIZE, safe * USAGE_TREND_PAGE_SIZE + USAGE_TREND_PAGE_SIZE);
}

export function findKey(page: UsagePage, id: string | null | undefined): UsageKey | null {
  return page.keys.find((key) => key.id === id) ?? null;
}

export function rangeCaption(range: Pick<UsagePage["range"], "start" | "end">, localeTag: string): string {
  return `${formatUsageMoment(range.start, localeTag, false)} — ${formatUsageMoment(range.end, localeTag, false)}`;
}

function usageDateTimeFormatter(localeTag: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(localeTag, { timeZone: "Asia/Shanghai", hourCycle: "h23", ...options });
}

/** Beijing wall-clock timestamp (independent of the browser time zone). */
export function formatUsageMoment(iso: string, localeTag: string, withYear: boolean = true): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return usageDateTimeFormatter(localeTag, {
    ...(withYear ? { year: "numeric" as const } : {}),
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(date);
}

export function formatBucketTick(iso: string, bucketSeconds: number, localeTag: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  if (bucketSeconds <= 3600) {
    return usageDateTimeFormatter(localeTag, { hour: "2-digit", minute: "2-digit" }).format(date);
  }
  if (bucketSeconds >= 30 * 86400) {
    return usageDateTimeFormatter(localeTag, { year: "2-digit", month: "2-digit" }).format(date);
  }
  return usageDateTimeFormatter(localeTag, { month: "2-digit", day: "2-digit" }).format(date);
}

export function usageBeijingYear(iso: string): number {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return Number.NaN;
  const year = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", year: "numeric" }).formatToParts(date).find((part) => part.type === "year")?.value;
  return Number(year);
}

export function formatBucketRange(iso: string, bucketSeconds: number, localeTag: string): string {
  const start = new Date(iso);
  if (Number.isNaN(start.getTime())) return iso;
  const end = new Date(start.getTime() + bucketSeconds * 1000);
  const format = (date: Date) => usageDateTimeFormatter(localeTag, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date);
  return `${format(start)} – ${format(end)}`;
}

export function sortedKeyModels(models: readonly UsageModelSlice[]): UsageModelSlice[] {
  return sortedModelSlices(models);
}
