<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import type { UsageKeyOption, UsagePage, UsageRange } from "../api/generated/dashboard-v4.ts";
import {
  USAGE_MODE_LABEL_KEYS,
  USAGE_MODE_ORDER,
  USAGE_RANGE_LABEL_KEYS,
  USAGE_RANGE_ORDER,
  USAGE_UNATTRIBUTED_KEY_ID,
  formatUsageMoment,
  hourWindowLabel,
  normalizeUsageQuery,
  rangeCaption,
  summaryRates,
  usageBeijingYear,
  usageQueryKey,
  usageQueryToRoute,
  type UsageQueryState,
} from "../domain/usage-analytics.ts";
import { locale, t } from "../i18n/index.ts";
import { useUsageAnalyticsStore } from "../stores/usageAnalytics.ts";
import { dashboardErrorDetail } from "../utils/errors.ts";
import UsageInsights from "../components/usage/UsageInsights.vue";
import UsageMetrics from "../components/usage/UsageMetrics.vue";
import UsageModels from "../components/usage/UsageModels.vue";
import UsagePricingSummary from "../components/usage/UsagePricingSummary.vue";
import UsageRhythm from "../components/usage/UsageRhythm.vue";
import UsageSidePanel from "../components/usage/UsageSidePanel.vue";
import UsageTrend from "../components/usage/UsageTrend.vue";
import { usageChartColors, usageKeyColor, usageReadableText } from "../components/usage/usageChartTheme.ts";
import "../styles/usage.css";

const store = useUsageAnalyticsStore();
const route = useRoute();
const router = useRouter();
const initialQuery = normalizeUsageQuery(route.query as Record<string, unknown>);
const activeQuery = ref<UsageQueryState>(initialQuery);
const singleKey = ref(initialQuery.mode === "single" ? initialQuery.key ?? "" : "");
const compareA = ref(initialQuery.mode === "compare" ? initialQuery.a ?? "" : "");
const compareB = ref(initialQuery.mode === "compare" ? initialQuery.b ?? "" : "");
const exportStatus = ref("");

const queryKey = computed(() => usageQueryKey(activeQuery.value));
const page = computed<UsagePage | null>(() => store.dataKey === queryKey.value ? store.page : null);
const loading = computed(() => store.loading || (!page.value && !store.error));
const errorMessage = computed(() => store.error ? dashboardErrorDetail(store.error) : "");
const colors = computed(() => usageChartColors());

watch(activeQuery, (query) => {
  if (query.mode === "single" && query.key) singleKey.value = query.key;
  if (query.mode === "compare" && query.a && query.b) {
    compareA.value = query.a;
    compareB.value = query.b;
  }
}, { immediate: true });

// Sentinels for future comparisons: remember the latest all-Key ranking so
// entering compare mode from a single-Key page still defaults to used Keys.
const lastRankingIds = ref<string[]>([]);
watch(page, (data) => {
  if (data?.mode === "all") lastRankingIds.value = data.keys.map((key) => key.id);
}, { immediate: true });

const keyOptions = computed<UsageKeyOption[]>(() => {
  const data = page.value;
  if (!data) return [];
  const result: UsageKeyOption[] = [];
  const seen = new Set<string>();
  const add = (id: string, name: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    result.push({ id, name: name || id });
  };
  for (const option of data.keyOptions) add(option.id, option.name);
  for (const key of data.keys) add(key.id, key.name);
  for (const id of [activeQuery.value.key, activeQuery.value.a, activeQuery.value.b]) {
    if (id) add(id, data.keys.find((key) => key.id === id)?.name ?? id);
  }
  return result;
});

const currentRangeCaption = computed(() => page.value ? rangeCaption(page.value.range, locale.value) : "");
const asOfText = computed(() => page.value ? t("数据截至 {time} · UTC+8", { time: formatUsageMoment(page.value.asOf, locale.value, false) }) : "");
const calendarNote = computed(() => {
  const data = page.value;
  if (!data) return "";
  const years = data.range.holidayCalendarYears;
  const list = years.join("、");
  const outside = !years.includes(usageBeijingYear(data.range.start)) || !years.includes(usageBeijingYear(data.range.end));
  return outside
    ? t("法定节假日日历覆盖 {years} 年（国务院公布的放假安排）；当前范围包含未覆盖年份，仅按周一至周五与周末规则判断高峰。", { years: list })
    : t("法定节假日日历覆盖 {years} 年（国务院公布的放假安排）。", { years: list });
});

const ROUTE_FIELDS = ["range", "mode", "key", "a", "b"] as const;
function routeMatchesCanonical(canonical: Record<string, string>): boolean {
  for (const field of ROUTE_FIELDS) {
    const expected = canonical[field];
    const actual = route.query[field];
    if (expected === undefined) {
      if (actual !== undefined) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function syncRoute(): void {
  if (route.name !== "usage") return;
  const normalized = normalizeUsageQuery(route.query as Record<string, unknown>);
  const canonical = usageQueryToRoute(normalized);
  if (!routeMatchesCanonical(canonical)) {
    void router.replace({ name: "usage", query: canonical });
    return;
  }
  activeQuery.value = normalized;
  void store.load(normalized);
}

function go(next: UsageQueryState): void {
  const canonical = usageQueryToRoute(next);
  void router.replace({ name: "usage", query: canonical });
}

function refresh(): void {
  if (route.name !== "usage") return;
  syncRoute();
}

function setRange(range: UsageRange): void {
  if (range === activeQuery.value.range) return;
  go({ ...activeQuery.value, range });
}

function setMode(mode: "all" | "single" | "compare"): void {
  if (mode === activeQuery.value.mode) return;
  const range = activeQuery.value.range;
  if (mode === "all") {
    go({ range, mode: "all" });
    return;
  }
  if (mode === "single") {
    const key = singleKey.value || activeQuery.value.key || page.value?.keys[0]?.id || keyOptions.value[0]?.id;
    if (!key) return;
    singleKey.value = key;
    go({ range, mode: "single", key });
    return;
  }
  const preferredIds: string[] = [];
  const rankedIds = page.value?.mode === "all" ? page.value.keys.map((key) => key.id) : lastRankingIds.value;
  for (const id of [...rankedIds, ...(page.value?.keys.map((key) => key.id) ?? []), ...keyOptions.value.map((option) => option.id)]) {
    if (!preferredIds.includes(id)) preferredIds.push(id);
  }
  let a = compareA.value || activeQuery.value.a || preferredIds[0] || "";
  let b = compareB.value || activeQuery.value.b || preferredIds.find((id) => id !== a) || "";
  if (!a || !b || a === b) {
    a = preferredIds[0] ?? "";
    b = preferredIds.find((id) => id !== a) ?? "";
  }
  if (!a || !b || a === b) return;
  compareA.value = a;
  compareB.value = b;
  go({ range, mode: "compare", a, b });
}

function modeDisabled(mode: "all" | "single" | "compare"): boolean {
  if (mode === "single") return keyOptions.value.length === 0;
  if (mode === "compare") return keyOptions.value.length < 2;
  return false;
}

function optionLabel(option: UsageKeyOption): string {
  if (option.id === USAGE_UNATTRIBUTED_KEY_ID) return option.name;
  const suffix = option.id.length > 10 ? option.id.slice(-8) : option.id;
  return `${option.name} · ${suffix}`;
}

function onSingleChange(event: Event): void {
  const key = (event.target as HTMLSelectElement).value;
  if (!key) return;
  singleKey.value = key;
  go({ range: activeQuery.value.range, mode: "single", key });
}

function onCompareChange(role: "a" | "b", event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  if (!value) return;
  const oldA = activeQuery.value.a || compareA.value;
  const oldB = activeQuery.value.b || compareB.value;
  let nextA = role === "a" ? value : oldA;
  let nextB = role === "b" ? value : oldB;
  if (nextA === nextB) {
    if (role === "a") { nextA = value; nextB = oldA; } else { nextA = oldB; nextB = value; }
  }
  if (!nextA || !nextB || nextA === nextB) return;
  compareA.value = nextA;
  compareB.value = nextB;
  go({ range: activeQuery.value.range, mode: "compare", a: nextA, b: nextB });
}

function swapCompare(): void {
  const a = activeQuery.value.a || compareA.value;
  const b = activeQuery.value.b || compareB.value;
  if (!a || !b) return;
  compareA.value = b;
  compareB.value = a;
  go({ range: activeQuery.value.range, mode: "compare", a: b, b: a });
}

function viewKey(id: string): void {
  singleKey.value = id;
  go({ range: activeQuery.value.range, mode: "single", key: id });
}

function tagColor(index: number): string {
  const id = index === 0 ? (activeQuery.value.a || compareA.value) : (activeQuery.value.b || compareB.value);
  return id ? usageKeyColor(id, keyOptions.value, colors.value, USAGE_UNATTRIBUTED_KEY_ID) : (colors.value.series[index] ?? colors.value.primary);
}

function csvCell(value: string | number): string {
  return '"' + String(value).replaceAll('"', '""') + '"';
}

function exportCsv(): void {
  const data = page.value;
  if (!data) return;
  const headers = [
    t("Key"), t("Token 数"), t("请求数"), t("缓存命中率"), t("成功率"), t("平均响应(ms)"),
    t("常用时段"), t("最常用模型"), t("高峰 Tokens"), t("低峰 Tokens"), t("高峰占比"),
  ];
  const details = new Map(data.details.map((detail) => [detail.id, detail]));
  const sortedKeys = [...data.keys].sort((a, b) => b.summary.tokens - a.summary.tokens);
  const rows: (string | number)[][] = [headers];
  for (const key of sortedKeys) {
    const summary = key.summary;
    const rates = summaryRates(summary);
    const detail = details.get(key.id);
    const hours = detail?.hours ?? [];
    rows.push([
      key.name, summary.tokens, summary.requests,
      `${(rates.hitRate * 100).toFixed(2)}%`,
      `${(rates.successRate * 100).toFixed(3)}%`,
      rates.avgLatencyMs === null ? "" : Math.round(rates.avgLatencyMs),
      hourWindowLabel(hours), detail?.models[0]?.model ?? "",
      summary.peakTokens, summary.lowTokens,
      `${summary.tokens > 0 ? (summary.peakTokens / summary.tokens * 100).toFixed(1) : "0.0"}%`,
    ]);
  }
  const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `ocg-key-usage-${activeQuery.value.mode}-${activeQuery.value.range}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  exportStatus.value = t("已导出当前视图的 {count} 个 Key。", { count: sortedKeys.length });
}

watch(() => route.fullPath, () => {
  if (route.name === "usage") syncRoute();
}, { immediate: true });
</script>

<template>
  <div class="usage-page" :aria-busy="loading">
    <template v-if="!page">
      <div v-if="errorMessage" class="usage-state usage-state--error" role="alert">
        <strong>{{ t("无法加载用量分析") }}</strong>
        <p>{{ errorMessage }}</p>
        <button class="usage-ghost-btn" type="button" @click="refresh">{{ t("重试") }}</button>
      </div>
      <div v-else class="usage-state" role="status">
        <span class="usage-loading-dot" aria-hidden="true"></span>
        <span>{{ t("正在加载用量分析…") }}</span>
      </div>
    </template>

    <template v-else>
      <div class="usage-view-lead">
        <p>{{ t("从 Token、缓存、使用规律和模型构成，看清每个 Key 的用量画像。") }}</p>
        <div class="usage-view-actions">
          <span v-if="store.loading" class="usage-refreshing" role="status">{{ t("正在更新…") }}</span>
          <span class="usage-asof">{{ asOfText }}</span>
          <button class="usage-ghost-btn" type="button" :aria-label="t('导出当前视图为 CSV')" @click="exportCsv">
            <svg class="usage-export-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M7.5 10.5 12 15l4.5-4.5M4 20h16" /></svg>
            {{ t("导出 CSV") }}
          </button>
        </div>
      </div>

      <div v-if="errorMessage" class="usage-error-banner" role="alert">
        <span>{{ errorMessage }}</span>
        <button class="usage-ghost-btn" type="button" @click="refresh">{{ t("重试") }}</button>
      </div>

      <section class="usage-panel usage-controls" :aria-label="t('分析筛选')">
        <div class="usage-control-row">
          <span class="usage-control-label">{{ t("查看") }}</span>
          <div class="usage-segmented" role="group" :aria-label="t('查看方式')">
            <button
              v-for="option in USAGE_MODE_ORDER"
              :key="option"
              class="usage-seg-btn"
              :class="{ 'is-active': activeQuery.mode === option }"
              type="button"
              :aria-pressed="activeQuery.mode === option"
              :data-usage-mode="option"
              :disabled="modeDisabled(option)"
              @click="setMode(option)"
            >{{ t(USAGE_MODE_LABEL_KEYS[option]) }}</button>
          </div>
          <div class="usage-key-control">
            <span v-if="activeQuery.mode === 'all'" class="usage-panel-sub">{{ t("全部 {count} 个 Key · 聚合视图", { count: page.keys.length }) }}</span>
            <div v-else-if="activeQuery.mode === 'single'" class="usage-picker">
              <div class="usage-select-wrap">
                <select class="usage-select" :value="activeQuery.key ?? ''" :aria-label="t('选择要查看的 Key')" @change="onSingleChange">
                  <option v-for="option in keyOptions" :key="option.id" :value="option.id">{{ optionLabel(option) }}</option>
                </select>
              </div>
            </div>
            <template v-else>
              <div class="usage-picker">
                <span class="usage-picker-tag" :style="{ background: tagColor(0), color: usageReadableText(tagColor(0)) }">A</span>
                <div class="usage-select-wrap">
                  <select class="usage-select" :value="activeQuery.a ?? ''" :aria-label="t('对比 Key A')" @change="onCompareChange('a', $event)">
                    <option v-for="option in keyOptions" :key="option.id" :value="option.id">{{ optionLabel(option) }}</option>
                  </select>
                </div>
              </div>
              <button class="usage-swap-btn" type="button" :aria-label="t('交换 Key A 和 Key B')" :title="t('交换 A / B')" @click="swapCompare">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8h14M15 4l4 4-4 4M19 16H5M9 12l-4 4 4 4" /></svg>
              </button>
              <div class="usage-picker">
                <span class="usage-picker-tag" :style="{ background: tagColor(1), color: usageReadableText(tagColor(1)) }">B</span>
                <div class="usage-select-wrap">
                  <select class="usage-select" :value="activeQuery.b ?? ''" :aria-label="t('对比 Key B')" @change="onCompareChange('b', $event)">
                    <option v-for="option in keyOptions" :key="option.id" :value="option.id">{{ optionLabel(option) }}</option>
                  </select>
                </div>
              </div>
            </template>
          </div>
        </div>
        <div class="usage-control-row">
          <span class="usage-control-label">{{ t("时间范围") }}</span>
          <div class="usage-segmented" role="group" :aria-label="t('时间范围')">
            <button
              v-for="option in USAGE_RANGE_ORDER"
              :key="option"
              class="usage-seg-btn"
              :class="{ 'is-active': activeQuery.range === option }"
              type="button"
              :aria-pressed="activeQuery.range === option"
              :data-usage-range="option"
              @click="setRange(option)"
            >{{ t(USAGE_RANGE_LABEL_KEYS[option]) }}</button>
          </div>
          <span class="usage-range-caption">{{ currentRangeCaption }}</span>
        </div>
      </section>

      <UsageMetrics
        :mode="activeQuery.mode"
        :range-all="activeQuery.range === 'all'"
        :summary="page.summary"
        :previous-summary="page.previousSummary"
        :keys="page.keys"
        :key-options="keyOptions"
      />
      <UsagePricingSummary :mode="activeQuery.mode" :summary="page.summary" :keys="page.keys" :key-options="keyOptions" />
      <UsageTrend :key="queryKey" :mode="activeQuery.mode" :range="page.range" :keys="page.keys" :key-options="keyOptions" :summary="page.summary" />
      <div class="usage-analysis-grid">
        <UsageRhythm :mode="activeQuery.mode" :aggregate="page.aggregate" :details="page.details" :keys="page.keys" :key-options="keyOptions" />
        <UsageSidePanel :mode="activeQuery.mode" :keys="page.keys" :details="page.details" :key-options="keyOptions" @view-key="viewKey" />
      </div>
      <div class="usage-analysis-grid usage-analysis-grid--bottom">
        <UsageModels :mode="activeQuery.mode" :aggregate="page.aggregate" :details="page.details" :keys="page.keys" :key-options="keyOptions" />
        <UsageInsights
          :mode="activeQuery.mode"
          :range="page.range"
          :summary="page.summary"
          :previous-summary="page.previousSummary"
          :keys="page.keys"
          :aggregate="page.aggregate"
          :details="page.details"
          :key-options="keyOptions"
        />
      </div>
      <footer class="usage-footnote">
        <p><strong>{{ t("统计口径") }}</strong>{{ t("：依据真实逻辑请求日志聚合；成功率按成功逻辑请求数 / 总逻辑请求数计算，流式中、结果未知等未成功状态计入分母；平均响应仅统计有耗时记录的请求。") }}</p>
        <p><strong>{{ t("定价时段") }}</strong>{{ t("：按照 DeepSeek 规划，北京时间周一至周五 09:00–12:00、14:00–18:00 为高峰，周末及中国法定节假日全天为低峰；全部 Tokens 按逻辑请求时间归类，不区分模型。") }} {{ calendarNote }}</p>
        <p class="usage-export-status" role="status" aria-live="polite">{{ exportStatus }}</p>
      </footer>
    </template>
  </div>
</template>
