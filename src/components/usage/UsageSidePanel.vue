<script setup lang="ts">
import { computed } from "vue";
import type { UsageKey, UsageKeyDetail, UsageKeyOption, UsageMode } from "../../api/generated/dashboard-v4.ts";
import {
  USAGE_UNATTRIBUTED_KEY_ID,
  formatLatency,
  formatUsagePercent,
  hourWindowLabel,
  summaryRates,
} from "../../domain/usage-analytics.ts";
import { t } from "../../i18n/index.ts";
import { formatNumber, formatTokens } from "../../utils/format.ts";
import { usageChartColors, usageKeyColor } from "./usageChartTheme.ts";

const props = defineProps<{
  mode: UsageMode;
  keys: UsageKey[];
  details: UsageKeyDetail[];
  keyOptions: UsageKeyOption[];
}>();
const emit = defineEmits<{ viewKey: [id: string] }>();

const colors = computed(() => usageChartColors());
const rankedKeys = computed(() => [...props.keys].sort((a, b) => b.summary.tokens - a.summary.tokens || b.summary.requests - a.summary.requests));
const totalTokens = computed(() => props.keys.reduce((sum, key) => sum + key.summary.tokens, 0));

function keyColor(key: UsageKey): string {
  return usageKeyColor(key.id, props.keyOptions, colors.value, USAGE_UNATTRIBUTED_KEY_ID);
}
function hitRate(key: UsageKey): string {
  return formatUsagePercent(summaryRates(key.summary).hitRate, 1);
}
function shareOfTotal(key: UsageKey): string {
  return formatUsagePercent(totalTokens.value > 0 ? key.summary.tokens / totalTokens.value : 0, 1);
}

const singleKey = computed(() => props.keys[0] ?? null);
const singleDetail = computed(() => props.details[0] ?? null);
const singleItems = computed(() => {
  const key = singleKey.value;
  const detail = singleDetail.value;
  if (!key) return [];
  const rates = summaryRates(key.summary);
  const models = detail?.models ?? [];
  const modelTotal = models.reduce((sum, model) => sum + model.tokens, 0);
  const topModel = models[0];
  const modelText = topModel ? `${topModel.model} · ${formatUsagePercent(modelTotal > 0 ? topModel.tokens / modelTotal : 0, 0)}` : "—";
  return [
    { key: "time", label: t("常用时段"), value: hourWindowLabel(detail?.hours ?? []), text: true },
    { key: "activeDays", label: t("活跃天数"), value: `${formatNumber(key.summary.activeDays)} ${t("天")}`, text: false },
    { key: "dailyTokens", label: t("日均 Tokens"), value: formatTokens(key.summary.activeDays > 0 ? key.summary.tokens / key.summary.activeDays : 0), text: false },
    { key: "avgTokens", label: t("平均每请求"), value: `${formatTokens(rates.avgTokens)} Tokens`, text: false },
    { key: "avgLatency", label: t("平均响应"), value: formatLatency(rates.avgLatencyMs), text: false },
    { key: "successRate", label: t("成功率"), value: formatUsagePercent(rates.successRate, 2), text: false },
    { key: "cachedTokens", label: t("缓存 Tokens"), value: formatTokens(key.summary.cachedTokens), text: false },
    { key: "topModel", label: t("最常用模型"), value: modelText, text: true },
  ];
});

function topModelName(detail: UsageKeyDetail | undefined): string {
  return detail?.models[0]?.model ?? "—";
}
const compareRows = computed(() => {
  const [a, b] = props.keys.slice(0, 2);
  if (!a || !b) return [];
  const [detailA, detailB] = [props.details[0], props.details[1]];
  const sa = a.summary;
  const sb = b.summary;
  const ra = summaryRates(sa);
  const rb = summaryRates(sb);
  const ratioDiff = (x: number, y: number): string => y > 0 ? `${(x / y).toFixed(2)}×` : "—";
  const pctDiff = (x: number, y: number, digits: number): string => {
    if (y === 0) return "—";
    const value = (x - y) / y * 100;
    if (Math.abs(value) < 0.005) return "—";
    return `${value > 0 ? "+" : "−"}${Math.abs(value).toFixed(digits)}%`;
  };
  const durationDiff = (x: number | null, y: number | null): string => {
    if (x === null || y === null) return "—";
    const value = x - y;
    if (Math.abs(value) < 50) return "—";
    return `${value > 0 ? "+" : "−"}${formatLatency(Math.abs(value))}`;
  };
  const windowA = hourWindowLabel(detailA?.hours ?? []);
  const windowB = hourWindowLabel(detailB?.hours ?? []);
  const modelA = topModelName(detailA);
  const modelB = topModelName(detailB);
  return [
    { key: "tokens", label: t("总 Tokens"), a: formatTokens(sa.tokens), b: formatTokens(sb.tokens), diff: ratioDiff(sa.tokens, sb.tokens) },
    { key: "requests", label: t("请求数"), a: formatNumber(sa.requests), b: formatNumber(sb.requests), diff: ratioDiff(sa.requests, sb.requests) },
    { key: "hitRate", label: t("缓存命中率"), a: formatUsagePercent(ra.hitRate, 1), b: formatUsagePercent(rb.hitRate, 1), diff: pctDiff(ra.hitRate, rb.hitRate, 1) },
    { key: "avgTokens", label: t("平均每请求"), a: formatTokens(ra.avgTokens), b: formatTokens(rb.avgTokens), diff: ratioDiff(ra.avgTokens, rb.avgTokens) },
    { key: "successRate", label: t("成功率"), a: formatUsagePercent(ra.successRate, 2), b: formatUsagePercent(rb.successRate, 2), diff: pctDiff(ra.successRate, rb.successRate, 2) },
    { key: "avgLatency", label: t("平均响应"), a: formatLatency(ra.avgLatencyMs), b: formatLatency(rb.avgLatencyMs), diff: durationDiff(ra.avgLatencyMs, rb.avgLatencyMs) },
    { key: "window", label: t("常用时段"), a: windowA || "—", b: windowB || "—", diff: windowA === windowB ? t("相同") : t("错峰"), text: true },
    { key: "model", label: t("最常用模型"), a: modelA, b: modelB, diff: (modelA === modelB) ? t("相同") : t("不同"), text: true },
  ];
});
function compareColor(index: number): string {
  const key = props.keys[index];
  return key ? keyColor(key) : colors.value.primary;
}
</script>

<template>
  <section v-if="mode === 'all'" class="usage-panel usage-side-panel" :aria-labelledby="'usage-rank-title'">
    <div class="usage-panel-head">
      <div>
        <h2 id="usage-rank-title" class="usage-panel-title">{{ t("Key 用量排行") }}</h2>
        <p class="usage-panel-sub">{{ t("按 Tokens 降序 · 点击 Key 查看单个分析") }}</p>
      </div>
      <span class="usage-panel-sub">{{ t("{count} 个 Key", { count: rankedKeys.length }) }}</span>
    </div>
    <div class="usage-rank-head" aria-hidden="true">
      <span>Key</span><span>Tokens</span><span>{{ t("命中率") }}</span>
    </div>
    <div class="usage-rank-list">
      <div v-for="key in rankedKeys" :key="key.id" class="usage-rank-row">
        <button class="usage-rank-key-btn" type="button" :title="key.name" :aria-label="t('查看 {name} 的单独分析', { name: key.name })" @click="emit('viewKey', key.id)">
          <span class="usage-mini-dot" :style="{ background: keyColor(key) }"></span>
          <span class="usage-rank-name">{{ key.name }}</span>
        </button>
        <span class="usage-rank-num">{{ formatTokens(key.summary.tokens) }}<small>{{ shareOfTotal(key) }}</small></span>
        <span class="usage-rank-num">{{ hitRate(key) }}</span>
      </div>
      <div v-if="rankedKeys.length === 0" class="usage-empty">{{ t("当前范围暂无请求记录") }}</div>
    </div>
  </section>

  <section v-else-if="mode === 'single'" class="usage-panel usage-side-panel" :aria-labelledby="'usage-profile-title'">
    <div class="usage-panel-head">
      <div>
        <h2 id="usage-profile-title" class="usage-panel-title">{{ t("Key 速览") }}</h2>
        <p class="usage-panel-sub">{{ t("当前时间范围的用量画像") }}</p>
      </div>
    </div>
    <template v-if="singleKey">
      <div class="usage-profile-id">
        <span class="usage-mini-dot" :style="{ background: keyColor(singleKey) }"></span>
        <span class="usage-profile-name">{{ singleKey.name }}</span>
      </div>
      <div class="usage-profile-grid">
        <div v-for="item in singleItems" :key="item.key" class="usage-profile-item">
          <div class="usage-profile-label">{{ item.label }}</div>
          <div class="usage-profile-value" :class="{ 'usage-profile-value--text': item.text }" :title="item.value">{{ item.value }}</div>
        </div>
      </div>
    </template>
    <div v-else class="usage-empty">{{ t("当前范围暂无请求记录") }}</div>
  </section>

  <section v-else class="usage-panel usage-side-panel" :aria-labelledby="'usage-compare-title'">
    <div class="usage-panel-head">
      <div>
        <h2 id="usage-compare-title" class="usage-panel-title">{{ t("并排对比") }}</h2>
        <p class="usage-panel-sub">{{ t("A vs B · 相同时间范围") }}</p>
      </div>
    </div>
    <div class="usage-table-wrap">
      <table class="usage-compare-table">
        <thead>
          <tr>
            <th>{{ t("指标") }}</th>
            <th v-for="(key, index) in keys.slice(0, 2)" :key="key.id" :title="key.name">
              <span class="usage-col-head"><span class="usage-mini-dot" :style="{ background: compareColor(index) }"></span>{{ index === 0 ? "A" : "B" }}</span>
            </th>
            <th>{{ t("A 较 B") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in compareRows" :key="row.key">
            <td>{{ row.label }}</td>
            <td :class="{ 'usage-compare-text': row.text }">{{ row.a }}</td>
            <td :class="{ 'usage-compare-text': row.text }">{{ row.b }}</td>
            <td class="usage-compare-diff" :class="{ 'usage-compare-diff--strong': row.diff !== '—' }">{{ row.diff }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
