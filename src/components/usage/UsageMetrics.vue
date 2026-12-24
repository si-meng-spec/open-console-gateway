<script setup lang="ts">
import { computed } from "vue";
import type { UsageKey, UsageKeyOption, UsageMode, UsageSummary } from "../../api/generated/dashboard-v4.ts";
import {
  USAGE_UNATTRIBUTED_KEY_ID,
  deltaPercent,
  formatLatency,
  formatUsagePercent,
  summaryRates,
  type UsageDelta,
  type UsageRates,
} from "../../domain/usage-analytics.ts";
import { t } from "../../i18n/index.ts";
import { formatNumber, formatTokens } from "../../utils/format.ts";
import { usageChartColors, usageKeyColor } from "./usageChartTheme.ts";

const props = defineProps<{
  mode: UsageMode;
  rangeAll: boolean;
  summary: UsageSummary;
  previousSummary: UsageSummary | null;
  keys: UsageKey[];
  keyOptions: UsageKeyOption[];
}>();

const colors = computed(() => usageChartColors());
const rates = computed<UsageRates>(() => summaryRates(props.summary));
const previousRates = computed<UsageRates | null>(() => props.previousSummary ? summaryRates(props.previousSummary) : null);
const keyColors = computed(() => Object.fromEntries(props.keys.map((key) => [key.id, usageKeyColor(key.id, props.keyOptions, colors.value, USAGE_UNATTRIBUTED_KEY_ID)])) as Record<string, string>);
const tokenSplit = computed(() => {
  const summary = props.summary;
  const total = summary.tokens || 1;
  const cached = summary.cachedTokens / total;
  const uncached = Math.max(0, summary.promptTokens - summary.cachedTokens) / total;
  const output = summary.completionTokens / total;
  return { cached, uncached, output };
});
const compareKeys = computed(() => props.keys.slice(0, 2));

function delta(current: number, previous: number | null | undefined): UsageDelta {
  return deltaPercent(current, previous);
}
function deltaClass(value: UsageDelta): string {
  return value.kind === "none" ? "usage-delta usage-delta--flat" : `usage-delta usage-delta--${value.kind}`;
}
function deltaText(value: UsageDelta): string {
  if (value.kind === "none") return props.rangeAll ? t("全部历史") : t("暂无上期数据");
  if (value.kind === "flat") return t("持平");
  const arrow = value.kind === "up" ? "↑ " : "↓ ";
  return `${arrow}${Math.abs(value.percent).toFixed(1)}%`;
}
function keyColor(index: number): string {
  const key = compareKeys.value[index];
  return key ? keyColors.value[key.id] ?? colors.value.primary : colors.value.primary;
}
function pairValue(lineKey: "requests" | "hitRate" | "successRate", index: number): string {
  const key = compareKeys.value[index];
  if (!key) return "—";
  const value = summaryRates(key.summary);
  if (lineKey === "requests") return formatNumber(key.summary.requests);
  if (lineKey === "hitRate") return formatUsagePercent(value.hitRate, 1);
  return formatUsagePercent(value.successRate, 2);
}
function pairLatency(index: number): string {
  const key = compareKeys.value[index];
  return key ? formatLatency(summaryRates(key.summary).avgLatencyMs) : "—";
}
</script>

<template>
  <section class="usage-metrics-panel" :aria-label="t('核心指标')">
    <template v-if="mode === 'compare'">
      <article class="usage-metric usage-metric--main usage-metric--pair">
        <h3 class="usage-metric-label">{{ t("总 Tokens") }}</h3>
        <div class="usage-metric-body">
          <div class="usage-pair-main-values">
            <div v-for="(key, index) in compareKeys" :key="key.id" class="usage-pair-main-card">
              <div class="usage-pair-name">
                <span class="usage-mini-dot" :style="{ background: keyColor(index) }"></span>
                <span>{{ index === 0 ? "A" : "B" }} · {{ key.name }}</span>
              </div>
              <div class="usage-pair-number">{{ formatTokens(key.summary.tokens) }}</div>
              <div class="usage-pair-sub">{{ t("输入") }} {{ formatTokens(key.summary.promptTokens) }} · {{ t("输出") }} {{ formatTokens(key.summary.completionTokens) }}</div>
            </div>
          </div>
          <div class="usage-metric-context">
            <span v-if="compareKeys.length === 2 && compareKeys[1].summary.tokens > 0">{{ t("A 是 B 的 {ratio}×", { ratio: (compareKeys[0].summary.tokens / compareKeys[1].summary.tokens).toFixed(2) }) }}</span>
            <span v-else>—</span>
          </div>
        </div>
      </article>
      <article class="usage-metric usage-metric--pair">
        <h3 class="usage-metric-label">{{ t("请求数") }}</h3>
        <div class="usage-metric-body">
          <div class="usage-pair-values">
            <div v-for="(key, index) in compareKeys" :key="key.id" class="usage-pair-line" :title="key.name">
              <span class="usage-mini-dot" :style="{ background: keyColor(index) }"></span>
              <span class="usage-pair-line-name">{{ index === 0 ? "A" : "B" }}</span>
              <span>{{ pairValue("requests", index) }}</span>
            </div>
          </div>
        </div>
      </article>
      <article class="usage-metric usage-metric--pair">
        <h3 class="usage-metric-label">{{ t("缓存命中率") }}</h3>
        <div class="usage-metric-body">
          <div class="usage-pair-values">
            <div v-for="(key, index) in compareKeys" :key="key.id" class="usage-pair-line" :title="key.name">
              <span class="usage-mini-dot" :style="{ background: keyColor(index) }"></span>
              <span class="usage-pair-line-name">{{ index === 0 ? "A" : "B" }}</span>
              <span>{{ pairValue("hitRate", index) }}</span>
            </div>
          </div>
        </div>
      </article>
      <article class="usage-metric usage-metric--pair">
        <h3 class="usage-metric-label">{{ t("成功率") }}</h3>
        <div class="usage-metric-body">
          <div class="usage-pair-values">
            <div v-for="(key, index) in compareKeys" :key="key.id" class="usage-pair-line" :title="key.name">
              <span class="usage-mini-dot" :style="{ background: keyColor(index) }"></span>
              <span class="usage-pair-line-name">{{ index === 0 ? "A" : "B" }}</span>
              <span>{{ pairValue("successRate", index) }}</span>
            </div>
          </div>
          <div class="usage-metric-context">
            <span>{{ t("平均响应") }} {{ pairLatency(0) }}<template v-if="compareKeys.length === 2"> / {{ pairLatency(1) }}</template></span>
          </div>
        </div>
      </article>
    </template>
    <template v-else>
      <article class="usage-metric usage-metric--main">
        <h3 class="usage-metric-label">{{ t("总 Tokens") }}</h3>
        <div class="usage-metric-body">
          <div class="usage-metric-value">{{ formatTokens(summary.tokens) }}</div>
          <div class="usage-metric-context">
            <span :class="deltaClass(delta(summary.tokens, previousSummary?.tokens))">{{ deltaText(delta(summary.tokens, previousSummary?.tokens)) }}</span>
            <span v-if="previousSummary">{{ t("较上一周期") }}</span>
            <span>{{ t("输入") }} {{ formatTokens(summary.promptTokens) }} · {{ t("输出") }} {{ formatTokens(summary.completionTokens) }}</span>
          </div>
          <div class="usage-token-split" :aria-label="t('Token 构成')">
            <span :style="{ width: (tokenSplit.cached * 100).toFixed(2) + '%', background: colors.series[0] }"></span>
            <span :style="{ width: (tokenSplit.uncached * 100).toFixed(2) + '%', background: colors.series[1] }"></span>
            <span :style="{ width: (tokenSplit.output * 100).toFixed(2) + '%', background: colors.series[2] }"></span>
          </div>
          <div class="usage-split-legend">
            <span><i class="usage-mini-dot" :style="{ background: colors.series[0] }"></i>{{ t("缓存输入") }} {{ formatUsagePercent(tokenSplit.cached, 1) }}</span>
            <span><i class="usage-mini-dot" :style="{ background: colors.series[1] }"></i>{{ t("未缓存输入") }} {{ formatUsagePercent(tokenSplit.uncached, 1) }}</span>
            <span><i class="usage-mini-dot" :style="{ background: colors.series[2] }"></i>{{ t("输出") }} {{ formatUsagePercent(tokenSplit.output, 1) }}</span>
          </div>
        </div>
      </article>
      <article class="usage-metric">
        <h3 class="usage-metric-label">{{ t("请求数") }}</h3>
        <div class="usage-metric-body">
          <div class="usage-metric-value">{{ formatNumber(summary.requests) }}</div>
          <div class="usage-metric-context">
            <span :class="deltaClass(delta(summary.requests, previousSummary?.requests))">{{ deltaText(delta(summary.requests, previousSummary?.requests)) }}</span>
            <span v-if="previousSummary">{{ t("较上一周期") }}</span>
          </div>
        </div>
      </article>
      <article class="usage-metric">
        <h3 class="usage-metric-label">{{ t("缓存命中率") }}</h3>
        <div class="usage-metric-body">
          <div class="usage-metric-value">{{ formatUsagePercent(rates.hitRate, 1) }}</div>
          <div class="usage-metric-context">
            <span :class="deltaClass(delta(rates.hitRate, previousRates?.hitRate))">{{ deltaText(delta(rates.hitRate, previousRates?.hitRate)) }}</span>
            <span v-if="previousRates">{{ t("较上一周期") }}</span>
          </div>
        </div>
      </article>
      <article class="usage-metric">
        <h3 class="usage-metric-label">{{ t("成功率") }}</h3>
        <div class="usage-metric-body">
          <div class="usage-metric-value">{{ formatUsagePercent(rates.successRate, 2) }}</div>
          <div class="usage-metric-context">
            <span :class="deltaClass(delta(rates.successRate, previousRates?.successRate))">{{ deltaText(delta(rates.successRate, previousRates?.successRate)) }}</span>
            <span v-if="previousRates">{{ t("较上一周期") }}</span>
            <span>{{ t("平均响应") }} {{ formatLatency(rates.avgLatencyMs) }}</span>
          </div>
        </div>
      </article>
    </template>
  </section>
</template>
