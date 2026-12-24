<script setup lang="ts">
import { computed, ref } from "vue";
import type { UsageAggregate, UsageKey, UsageKeyDetail, UsageKeyOption, UsageMode } from "../../api/generated/dashboard-v4.ts";
import {
  USAGE_UNATTRIBUTED_KEY_ID,
  hourWindowLabel,
  topUsageShare,
  formatUsagePercent,
} from "../../domain/usage-analytics.ts";
import { locale, t } from "../../i18n/index.ts";
import { usageHourlyOption, usageWeekdayOption, type HourSeriesInput } from "./usageChartOptions.ts";
import { usageChartColors, usageKeyColor } from "./usageChartTheme.ts";
import { useUsageChart } from "./useUsageChart.ts";

const props = defineProps<{
  mode: UsageMode;
  aggregate: UsageAggregate;
  details: UsageKeyDetail[];
  keys: UsageKey[];
  keyOptions: UsageKeyOption[];
}>();

const hourRef = ref<HTMLElement | null>(null);
const weekdayRef = ref<HTMLElement | null>(null);
const colors = computed(() => usageChartColors());
const WEEKDAY_KEYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;
const weekdayLabels = computed(() => WEEKDAY_KEYS.map((key) => t(key)));

const hoursBy = computed<number[][]>(() => {
  if (props.mode === "compare") {
    return [0, 1].map((index) => props.details[index]?.hours ?? Array.from({ length: 24 }, () => 0));
  }
  if (props.mode === "single") return [props.details[0]?.hours ?? props.aggregate.hours];
  return [props.aggregate.hours];
});
const aggregateHours = computed(() => hoursBy.value[0] ?? props.aggregate.hours);
const weekdays = computed(() => props.aggregate.weekdays.length === 7 ? props.aggregate.weekdays : Array.from({ length: 7 }, (_, index) => props.aggregate.weekdays[index] ?? 0));
const hourlySeries = computed<HourSeriesInput[]>(() => {
  if (props.mode === "compare") {
    return props.keys.slice(0, 2).map((key, index) => ({
      name: `${index === 0 ? "A" : "B"} · ${key.name}`,
      color: usageKeyColor(key.id, props.keyOptions, colors.value, USAGE_UNATTRIBUTED_KEY_ID),
      values: hoursBy.value[index] ?? [],
    }));
  }
  return [{ name: t("Tokens"), color: colors.value.primary, values: aggregateHours.value }];
});
const peakText = computed(() => {
  if (props.mode === "compare") {
    return { a: hourWindowLabel(hoursBy.value[0] ?? []), b: hourWindowLabel(hoursBy.value[1] ?? []) };
  }
  return { window: hourWindowLabel(aggregateHours.value), share: formatUsagePercent(topUsageShare(aggregateHours.value), 0) };
});
const legendKeys = computed(() => props.keys.slice(0, 2).map((key, index) => ({
  id: key.id,
  letter: index === 0 ? "A" : "B",
  name: key.name,
  color: usageKeyColor(key.id, props.keyOptions, colors.value, USAGE_UNATTRIBUTED_KEY_ID),
})));
const workShare = computed(() => {
  const total = weekdays.value.reduce((sum, value) => sum + value, 0);
  return total > 0 ? weekdays.value.slice(0, 5).reduce((sum, value) => sum + value, 0) / total : 0;
});

useUsageChart(
  hourRef,
  () => usageHourlyOption({
    mode: props.mode,
    aggregateHours: aggregateHours.value,
    series: hourlySeries.value,
    colors: usageChartColors(),
    tokensLabel: t("Tokens"),
  }),
  [() => props.mode, () => props.aggregate, () => props.details, () => props.keys, () => props.keyOptions, locale],
);
useUsageChart(
  weekdayRef,
  () => usageWeekdayOption({
    values: weekdays.value,
    labels: weekdayLabels.value,
    colors: usageChartColors(),
    tokensLabel: t("Tokens"),
    shareLabel: t("占比"),
    localeTag: locale.value,
  }),
  [() => props.aggregate, () => props.keyOptions, locale],
);
</script>

<template>
  <section class="usage-panel usage-rhythm-panel" :aria-labelledby="'usage-rhythm-title'">
    <div class="usage-panel-head">
      <div>
        <h2 id="usage-rhythm-title" class="usage-panel-title">{{ t("使用规律") }}</h2>
        <p class="usage-panel-sub">{{ mode === "compare" ? t("24 小时分布 · 并排对比 A / B") : t("24 小时分布 · 单位：Tokens") }}</p>
      </div>
      <div class="usage-peak-note">
        <template v-if="mode === 'compare'">
          A {{ t("高峰") }} <strong>{{ peakText.a }}</strong> · B {{ t("高峰") }} <strong>{{ peakText.b }}</strong>
        </template>
        <template v-else>
          {{ t("高峰") }} <strong>{{ peakText.window }}</strong> · {{ t("占") }} <strong>{{ peakText.share }}</strong>
        </template>
      </div>
    </div>
    <div class="usage-rhythm-scroll">
      <div class="usage-rhythm-body">
        <div ref="hourRef" class="usage-rhythm-hour-chart" role="img" :aria-label="t('24 小时用量分布')"></div>
        <div class="usage-hour-caption">
          <div v-if="mode === 'compare'" class="usage-rhythm-legend">
            <span v-for="key in legendKeys" :key="key.id" class="usage-legend-item">
              <span class="usage-legend-dot" :style="{ background: key.color }"></span>{{ key.letter }} · {{ key.name }}
            </span>
            <span class="usage-legend-item"><span class="usage-legend-dot" :style="{ background: colors.peak }"></span>{{ t("橙色 = 高峰") }}</span>
          </div>
          <span v-else>{{ t("橙色柱为高峰时段") }}</span>
          <span>UTC+8</span>
        </div>
        <div class="usage-weekday-block">
          <div class="usage-weekday-head">
            <span>{{ t("周内分布") }}</span>
            <span><strong>{{ t("工作日") }} {{ formatUsagePercent(workShare, 0) }}</strong> · {{ t("周末") }} {{ formatUsagePercent(weekdays.reduce((sum, value) => sum + value, 0) > 0 ? 1 - workShare : 0, 0) }}</span>
          </div>
          <div ref="weekdayRef" class="usage-rhythm-weekday-chart" role="img" :aria-label="t('周内用量分布')"></div>
        </div>
      </div>
    </div>
  </section>
</template>
