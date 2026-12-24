<script setup lang="ts">
import { computed } from "vue";
import type { UsageKey, UsageKeyOption, UsageMode, UsageSummary } from "../../api/generated/dashboard-v4.ts";
import { USAGE_UNATTRIBUTED_KEY_ID, formatUsagePercent } from "../../domain/usage-analytics.ts";
import { t } from "../../i18n/index.ts";
import { formatNumber, formatTokens } from "../../utils/format.ts";
import { usageChartColors, usageKeyColor } from "./usageChartTheme.ts";

const props = defineProps<{
  mode: UsageMode;
  summary: UsageSummary;
  keys: UsageKey[];
  keyOptions: UsageKeyOption[];
}>();

const colors = computed(() => usageChartColors());
const rows = computed(() => {
  if (props.mode === "compare") {
    return props.keys.slice(0, 2).map((key, index) => ({
      id: key.id,
      label: `${index === 0 ? "A" : "B"} · ${key.name}`,
      color: usageKeyColor(key.id, props.keyOptions, colors.value, USAGE_UNATTRIBUTED_KEY_ID),
      summary: key.summary,
    }));
  }
  if (props.mode === "single") {
    const key = props.keys[0];
    if (!key) return [];
    return [{
      id: key.id,
      label: key.name,
      color: usageKeyColor(key.id, props.keyOptions, colors.value, USAGE_UNATTRIBUTED_KEY_ID),
      summary: props.summary,
    }];
  }
  return [{
    id: "__all__",
    label: t("全部 {count} 个 Key", { count: props.keys.length }),
    color: "",
    summary: props.summary,
  }];
});
const meta = computed(() => {
  const percent = (summary: UsageSummary) => formatUsagePercent(summary.requests > 0 ? summary.peakRequests / summary.requests : 0, 1);
  if (props.mode === "compare") {
    const [a, b] = props.keys;
    if (!a || !b) return "";
    return t("高峰请求：A {a}（{ap}） · B {b}（{bp}）", { a: formatNumber(a.summary.peakRequests), ap: percent(a.summary), b: formatNumber(b.summary.peakRequests), bp: percent(b.summary) });
  }
  return t("高峰请求 {count}（{share}）", { count: formatNumber(props.summary.peakRequests), share: percent(props.summary) });
});

function peakPercent(summary: UsageSummary): number {
  return summary.tokens > 0 ? summary.peakTokens / summary.tokens * 100 : 0;
}
function peakWidth(summary: UsageSummary): string { return `${peakPercent(summary).toFixed(2)}%`; }
function lowWidth(summary: UsageSummary): string { return summary.tokens > 0 ? `${(100 - peakPercent(summary)).toFixed(2)}%` : "0%"; }
function share(summary: UsageSummary, value: number): string { return formatUsagePercent(summary.tokens > 0 ? value / summary.tokens : 0, 1); }
</script>

<template>
  <section class="usage-panel usage-pricing-summary" :aria-label="t('定价时段用量')">
    <div class="usage-pricing-head">
      <h2 class="usage-pricing-title">{{ t("定价时段用量") }}</h2>
      <div class="usage-pricing-head-right">
        <p class="usage-pricing-sub">{{ t("高峰：周一至周五 09:00–12:00、14:00–18:00（北京时间，法定节假日除外）") }}</p>
        <span class="usage-pricing-source">{{ t("根据 DeepSeek 规划") }}</span>
      </div>
    </div>
    <div v-for="row in rows" :key="row.id" class="usage-pricing-row">
      <div class="usage-pricing-label">
        <span v-if="row.color" class="usage-mini-dot" :style="{ background: row.color }"></span>
        <span class="usage-pricing-label-name" :title="row.label">{{ row.label }}</span>
      </div>
      <div class="usage-pricing-bar" role="img" :aria-label="t('高峰 {peak}，低峰 {low}', { peak: formatUsagePercent(row.summary.tokens > 0 ? row.summary.peakTokens / row.summary.tokens : 0, 1), low: formatUsagePercent(row.summary.tokens > 0 ? row.summary.lowTokens / row.summary.tokens : 0, 1) })">
        <span class="usage-pricing-bar-peak" :style="{ width: peakWidth(row.summary) }"></span>
        <span class="usage-pricing-bar-low" :style="{ width: lowWidth(row.summary), background: colors.low }"></span>
      </div>
      <div class="usage-pricing-values">
        <span class="usage-pricing-item usage-pricing-item--peak">
          <span class="usage-mini-dot" :style="{ background: colors.peak }"></span>{{ t("高峰") }} <strong>{{ formatTokens(row.summary.peakTokens) }}</strong><small>{{ share(row.summary, row.summary.peakTokens) }}</small>
        </span>
        <span class="usage-pricing-item">
          <span class="usage-mini-dot" :style="{ background: colors.low }"></span>{{ t("低峰") }} <strong>{{ formatTokens(row.summary.lowTokens) }}</strong><small>{{ share(row.summary, row.summary.lowTokens) }}</small>
        </span>
      </div>
    </div>
    <p class="usage-pricing-meta">{{ meta }}</p>
  </section>
</template>
