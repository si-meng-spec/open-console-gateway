<script setup lang="ts">
import { computed } from "vue";
import type {
  UsageAggregate,
  UsageKey,
  UsageKeyDetail,
  UsageKeyOption,
  UsageMode,
  UsageRange,
  UsageRangeInfo,
  UsageSummary,
} from "../../api/generated/dashboard-v4.ts";
import {
  USAGE_RANGE_LABEL_KEYS,
  deltaPercent,
  formatLatency,
  formatUsagePercent,
  hourWindowLabel,
  summaryRates,
  topUsageShare,
} from "../../domain/usage-analytics.ts";
import { t } from "../../i18n/index.ts";
import { formatNumber, formatTokens } from "../../utils/format.ts";

const props = defineProps<{
  mode: UsageMode;
  range: UsageRangeInfo;
  summary: UsageSummary;
  previousSummary: UsageSummary | null;
  keys: UsageKey[];
  aggregate: UsageAggregate;
  details: UsageKeyDetail[];
  keyOptions: UsageKeyOption[];
}>();

function deltaLabel(current: number, previous: number): string {
  const delta = deltaPercent(current, previous);
  if (delta.kind === "none") return "—";
  if (delta.kind === "flat") return t("持平");
  return `${delta.kind === "up" ? "↑ " : "↓ "}${Math.abs(delta.percent).toFixed(1)}%`;
}
function modelSummary(detail: UsageKeyDetail | undefined): { name: string; share: number } | null {
  const models = detail?.models ?? [];
  const total = models.reduce((sum, model) => sum + model.tokens, 0);
  const top = models[0];
  if (!top || total <= 0) return null;
  return { name: top.model, share: top.tokens / total };
}

const insights = computed<string[]>(() => {
  const items: string[] = [];
  const mode = props.mode;
  const rangeLabel = t(USAGE_RANGE_LABEL_KEYS[props.range.range as UsageRange]);
  if (mode === "all") {
    const sorted = [...props.keys].sort((a, b) => b.summary.tokens - a.summary.tokens);
    if (sorted.length === 0) return [t("当前范围暂无请求记录")];
    const top = sorted[0];
    if (!top) return [t("当前范围暂无请求记录")];
    const total = props.summary.tokens;
    items.push(t("{key} 占本期 Token 的 {share}，请求数占 {requestShare}。", {
      key: top.name,
      share: formatUsagePercent(total > 0 ? top.summary.tokens / total : 0, 1),
      requestShare: formatUsagePercent(props.summary.requests > 0 ? top.summary.requests / props.summary.requests : 0, 1),
    }));
    if (sorted.length >= 2) {
      const byHit = [...sorted].sort((a, b) => summaryRates(b.summary).hitRate - summaryRates(a.summary).hitRate);
      const hi = byHit[0];
      const lo = byHit.at(-1);
      if (hi && lo) items.push(t("缓存命中率最高的是 {hi}（{hiRate}），最低的是 {lo}（{loRate}）。", {
        hi: hi.name, hiRate: formatUsagePercent(summaryRates(hi.summary).hitRate, 1),
        lo: lo.name, loRate: formatUsagePercent(summaryRates(lo.summary).hitRate, 1),
      }));
    }
    items.push(t("整体使用高峰集中在 {window}，这三个小时贡献 {share} 的 Tokens。", {
      window: hourWindowLabel(props.aggregate.hours),
      share: formatUsagePercent(topUsageShare(props.aggregate.hours), 0),
    }));
    if (props.previousSummary) {
      items.push(t("本期总 Tokens 较上一周期 {delta}，当前处于 {range} 窗口。", {
        delta: deltaLabel(props.summary.tokens, props.previousSummary.tokens),
        range: rangeLabel,
      }));
    } else {
      items.push(t("当前展示全部历史数据，累计 {tokens} Tokens，覆盖 {days} 个活跃日。", {
        tokens: formatTokens(props.summary.tokens), days: formatNumber(props.summary.activeDays),
      }));
    }
    const topModel = props.aggregate.models[0];
    if (topModel && items.length < 4) {
      items.push(t("最常用模型是 {model}，占 {share} 的 Tokens。", {
        model: topModel.model,
        share: formatUsagePercent(props.summary.tokens > 0 ? topModel.tokens / props.summary.tokens : 0, 0),
      }));
    }
    return items.slice(0, 4);
  }
  if (mode === "single") {
    const key = props.keys[0];
    if (!key) return [t("当前范围暂无请求记录")];
    const detail = props.details[0];
    const rates = summaryRates(key.summary);
    const topModel = modelSummary(detail);
    items.push(t("常用时段在 {window}，这三个小时贡献 {share} 的 Tokens。", {
      window: hourWindowLabel(detail?.hours ?? []),
      share: formatUsagePercent(topUsageShare(detail?.hours ?? []), 0),
    }));
    items.push(t("缓存命中率 {rate}，命中缓存输入 {cached} Tokens。", {
      rate: formatUsagePercent(rates.hitRate, 1), cached: formatTokens(key.summary.cachedTokens),
    }));
    items.push(t("{model} 是该 Key 使用最多的模型（{share}），平均每次请求消耗 {avg} Tokens。", {
      model: topModel?.name ?? "—", share: formatUsagePercent(topModel?.share ?? 0, 0), avg: formatTokens(rates.avgTokens),
    }));
    if (props.previousSummary) {
      items.push(t("本期总 Tokens 较上一周期 {delta}，平均响应 {latency}。", {
        delta: deltaLabel(key.summary.tokens, props.previousSummary.tokens), latency: formatLatency(rates.avgLatencyMs),
      }));
    } else if (props.range.range === "all") {
      items.push(t("全部历史中活跃 {days} 天，日均 {daily} Tokens。", {
        days: formatNumber(key.summary.activeDays), daily: formatTokens(key.summary.activeDays > 0 ? key.summary.tokens / key.summary.activeDays : 0),
      }));
    } else {
      items.push(t("当前范围没有上期对比数据；平均响应 {latency}，成功率 {rate}。", {
        latency: formatLatency(rates.avgLatencyMs), rate: formatUsagePercent(rates.successRate, 2),
      }));
    }
    return items.slice(0, 4);
  }
  const [a, b] = props.keys.slice(0, 2);
  if (!a || !b) return [t("当前范围暂无请求记录")];
  const ra = summaryRates(a.summary);
  const rb = summaryRates(b.summary);
  const ratio = b.summary.tokens > 0 ? `${(a.summary.tokens / b.summary.tokens).toFixed(2)}×` : "—";
  const hitDelta = deltaPercent(ra.hitRate, rb.hitRate);
  const hitText = hitDelta.kind === "none"
    ? (ra.hitRate === 0 && rb.hitRate === 0 ? t("两者的缓存命中率均为 0%。") : t("B 暂无可比较的缓存命中率。"))
    : hitDelta.kind === "flat"
      ? t("两者的缓存命中率相对持平。")
      : t("A 的缓存命中率较 B {direction} {percent}%。", { direction: hitDelta.kind === "up" ? t("高") : t("低"), percent: Math.abs(hitDelta.percent).toFixed(1) });
  items.push(t("A 的总 Tokens 是 B 的 {ratio}；{hitText}", { ratio, hitText }));
  const pa = hourWindowLabel(props.details[0]?.hours ?? []);
  const pb = hourWindowLabel(props.details[1]?.hours ?? []);
  items.push(t("使用规律：A 的用量集中在 {pa}，B 在 {pb}，{rhythm}", {
    pa, pb, rhythm: pa === pb ? t("两者节奏相近。") : t("两个 Key 的活跃时段不同。"),
  }));
  items.push(t("平均响应：A {aLatency}，B {bLatency}；平均每次请求 A {aAvg} Tokens，B {bAvg} Tokens。", {
    aLatency: formatLatency(ra.avgLatencyMs), bLatency: formatLatency(rb.avgLatencyMs),
    aAvg: formatTokens(ra.avgTokens), bAvg: formatTokens(rb.avgTokens),
  }));
  const ma = modelSummary(props.details[0]);
  const mb = modelSummary(props.details[1]);
  items.push(t("A 最常用的模型是 {am}（{as}），B 最常用的模型是 {bm}（{bs}）。", {
    am: ma?.name ?? "—", as: formatUsagePercent(ma?.share ?? 0, 0), bm: mb?.name ?? "—", bs: formatUsagePercent(mb?.share ?? 0, 0),
  }));
  return items.slice(0, 4);
});
</script>

<template>
  <section class="usage-panel usage-insights-panel" :aria-labelledby="'usage-insights-title'">
    <div class="usage-panel-head">
      <div>
        <h2 id="usage-insights-title" class="usage-panel-title">{{ t("值得注意") }}</h2>
        <p class="usage-panel-sub">{{ t("当前视图的自动归纳") }}</p>
      </div>
    </div>
    <ul class="usage-insight-list">
      <li v-for="(line, index) in insights" :key="index">
        <span class="usage-insight-mark" aria-hidden="true"></span>
        <p>{{ line }}</p>
      </li>
    </ul>
  </section>
</template>
