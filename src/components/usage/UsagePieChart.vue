<script setup lang="ts">
import { ref } from "vue";
import { locale, t } from "../../i18n/index.ts";
import { usagePieOption, type PieItemInput } from "./usageChartOptions.ts";
import { usageChartColors } from "./usageChartTheme.ts";
import { useUsageChart } from "./useUsageChart.ts";

const props = defineProps<{ items: PieItemInput[]; chartLabel: string }>();
const chartEl = ref<HTMLElement | null>(null);
useUsageChart(
  chartEl,
  () => usagePieOption({ items: props.items, colors: usageChartColors(), percentileLabel: t("占比") }),
  [() => props.items, () => props.chartLabel, locale],
);
</script>

<template>
  <div ref="chartEl" class="usage-model-pie-chart" role="img" :aria-label="chartLabel"></div>
</template>
