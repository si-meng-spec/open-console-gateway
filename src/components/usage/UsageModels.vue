<script setup lang="ts">
import { computed } from "vue";
import type { UsageAggregate, UsageKey, UsageKeyDetail, UsageKeyOption, UsageMode, UsageModelSlice } from "../../api/generated/dashboard-v4.ts";
import {
  USAGE_UNATTRIBUTED_KEY_ID,
  formatUsagePercent,
  groupCompareUsageModels,
  groupUsageModels,
  type UsageModelGroup,
} from "../../domain/usage-analytics.ts";
import { t } from "../../i18n/index.ts";
import { formatTokens } from "../../utils/format.ts";
import { usageChartColors, usageKeyColor, usageModelColor } from "./usageChartTheme.ts";
import UsagePieChart from "./UsagePieChart.vue";

const props = defineProps<{
  mode: UsageMode;
  aggregate: UsageAggregate;
  details: UsageKeyDetail[];
  keys: UsageKey[];
  keyOptions: UsageKeyOption[];
}>();

const colors = computed(() => usageChartColors());

function groupLabel(group: UsageModelGroup): string {
  return group.kind === "other" ? t("其他（{models}）", { models: group.members.join(",") }) : (group.model ?? "—");
}
function groupColor(group: UsageModelGroup): string {
  return group.kind === "other" ? colors.value.neutral : usageModelColor(group.model ?? "", colors.value);
}
const singleGroups = computed(() => {
  const raw: UsageModelSlice[] = props.mode === "all" ? props.aggregate.models : (props.details[0]?.models ?? props.aggregate.models);
  return groupUsageModels(raw).map((group) => ({ key: group.key, label: groupLabel(group), color: groupColor(group), tokens: group.tokens, share: group.share }));
});
const singleChartItems = computed(() => singleGroups.value.map((group) => ({ label: group.label, value: group.tokens, color: group.color })));
const compareGrouped = computed(() => {
  const a = props.details[0]?.models ?? [];
  const b = props.details[1]?.models ?? [];
  const grouped = groupCompareUsageModels(a, b);
  return { a: grouped.a.map((group) => ({ key: group.key, label: groupLabel(group), color: groupColor(group), tokens: group.tokens, share: group.share })), b: grouped.b.map((group) => ({ key: group.key, label: groupLabel(group), color: groupColor(group), tokens: group.tokens, share: group.share })) };
});
const compareAItems = computed(() => compareGrouped.value.a.map((group) => ({ label: group.label, value: group.tokens, color: group.color })));
const compareBItems = computed(() => compareGrouped.value.b.map((group) => ({ label: group.label, value: group.tokens, color: group.color })));
const compareLegend = computed(() => {
  const map = new Map<string, { key: string; label: string; color: string; aShare: number; bShare: number; aTokens: number; bTokens: number }>();
  for (const [side, groups] of [["a", compareGrouped.value.a], ["b", compareGrouped.value.b]] as const) {
    for (const group of groups) {
      const existing = map.get(group.key) ?? { key: group.key, label: group.label, color: group.color, aShare: 0, bShare: 0, aTokens: 0, bTokens: 0 };
      if (side === "a") { existing.aShare = group.share; existing.aTokens = group.tokens; } else { existing.bShare = group.share; existing.bTokens = group.tokens; }
      map.set(group.key, existing);
    }
  }
  return [...map.values()].sort((x, y) => Math.max(y.aShare, y.bShare) - Math.max(x.aShare, x.bShare) || (y.aTokens + y.bTokens) - (x.aTokens + x.bTokens));
});
function compareKeyColor(index: number): string {
  const key = props.keys[index];
  return key ? usageKeyColor(key.id, props.keyOptions, colors.value, USAGE_UNATTRIBUTED_KEY_ID) : colors.value.primary;
}
</script>

<template>
  <section class="usage-panel usage-models-panel" :aria-labelledby="'usage-models-title'">
    <div class="usage-panel-head">
      <div>
        <h2 id="usage-models-title" class="usage-panel-title">{{ t("模型构成") }}</h2>
        <p class="usage-panel-sub">{{ mode === "compare" ? t("按 Token 占比 · A / B") : t("按 Token 占比") }}</p>
      </div>
    </div>

    <template v-if="mode === 'compare'">
      <div class="usage-pie-compare-grid">
        <div v-for="(key, index) in keys.slice(0, 2)" :key="key.id" class="usage-pie-compare-col">
          <div class="usage-pie-compare-label">
            <span class="usage-mini-dot" :style="{ background: compareKeyColor(index) }"></span>
            <span :title="key.name">{{ index === 0 ? "A" : "B" }} · {{ key.name }}</span>
          </div>
          <div class="usage-pie-chart-wrap usage-pie-chart-wrap--compare">
            <UsagePieChart v-if="(index === 0 ? compareAItems : compareBItems).length" :items="index === 0 ? compareAItems : compareBItems" :chart-label="index === 0 ? t('A 模型占比饼图') : t('B 模型占比饼图')" />
            <div v-else class="usage-empty usage-empty--compact">{{ t("暂无数据") }}</div>
          </div>
        </div>
      </div>
      <div class="usage-pie-compare-legend">
        <div class="usage-pie-compare-head" aria-hidden="true">
          <span></span><span>{{ t("模型") }}</span><span>A</span><span>B</span>
        </div>
        <div v-for="row in compareLegend" :key="row.key" class="usage-pie-compare-row">
          <span class="usage-model-dot" :style="{ background: row.color }"></span>
          <span class="usage-model-name" :title="row.label">{{ row.label }}</span>
          <span class="usage-pie-pct">{{ formatUsagePercent(row.aShare, 0) }}</span>
          <span class="usage-pie-pct">{{ formatUsagePercent(row.bShare, 0) }}</span>
        </div>
        <div v-if="compareLegend.length === 0" class="usage-empty">{{ t("当前范围暂无模型数据") }}</div>
      </div>
    </template>

    <template v-else>
      <div v-if="singleGroups.length" class="usage-pie-layout">
        <div class="usage-pie-chart-wrap">
          <UsagePieChart :items="singleChartItems" :chart-label="t('模型 Token 占比饼图')" />
        </div>
        <div class="usage-pie-legend">
          <div v-for="group in singleGroups" :key="group.key" class="usage-pie-legend-row">
            <span class="usage-model-dot" :style="{ background: group.color }"></span>
            <span class="usage-model-name" :title="group.label">{{ group.label }}</span>
            <span class="usage-pie-share">{{ formatUsagePercent(group.share, 1) }}</span>
            <span class="usage-pie-token">{{ formatTokens(group.tokens) }}</span>
          </div>
        </div>
      </div>
      <div v-else class="usage-empty usage-models-empty">{{ t("当前范围暂无模型数据") }}</div>
    </template>
  </section>
</template>
