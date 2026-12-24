<script setup lang="ts">
import { ref } from "vue";
import type { UsageMode } from "../../api/generated/dashboard-v4.ts";
import { locale, t } from "../../i18n/index.ts";
import { usageOverlayTrendOption, type OverlaySeriesInput } from "./usageChartOptions.ts";
import { usageChartColors } from "./usageChartTheme.ts";
import { useUsageChart } from "./useUsageChart.ts";

const props = defineProps<{
  mode: UsageMode;
  series: OverlaySeriesInput[];
  bucketStarts: string[];
  bucketSeconds: number;
}>();

const chartEl = ref<HTMLElement | null>(null);
useUsageChart(
  chartEl,
  () => usageOverlayTrendOption({
    mode: props.mode,
    series: props.series,
    bucketStarts: props.bucketStarts,
    bucketSeconds: props.bucketSeconds,
    localeTag: locale.value,
    colors: usageChartColors(),
    totalLabel: t("总 Tokens"),
  }),
  [() => props.mode, () => props.series, () => props.bucketStarts, () => props.bucketSeconds, locale],
);
</script>

<template>
  <div ref="chartEl" class="usage-overlay-trend-chart" role="img" :aria-label="t('Token 走势图')"></div>
</template>
