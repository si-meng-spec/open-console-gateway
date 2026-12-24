<script setup lang="ts">
import { ref } from "vue";
import { locale, t } from "../../i18n/index.ts";
import { usageMiniTrendOption } from "./usageChartOptions.ts";
import { usageChartColors } from "./usageChartTheme.ts";
import { useUsageChart } from "./useUsageChart.ts";

const props = defineProps<{
  values: number[];
  keyName: string;
  color: string;
  bucketStarts: string[];
  bucketSeconds: number;
}>();

const chartEl = ref<HTMLElement | null>(null);
useUsageChart(
  chartEl,
  () => usageMiniTrendOption({
    values: props.values,
    keyName: props.keyName,
    color: props.color,
    bucketStarts: props.bucketStarts,
    bucketSeconds: props.bucketSeconds,
    localeTag: locale.value,
    colors: usageChartColors(),
  }),
  [() => props.values, () => props.keyName, () => props.color, () => props.bucketStarts, () => props.bucketSeconds, locale],
);
</script>

<template>
  <div ref="chartEl" class="usage-mini-trend-chart" role="img" :aria-label="t('{name} Token 走势', { name: keyName })"></div>
</template>
