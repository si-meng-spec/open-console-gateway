import { nextTick, onBeforeUnmount, onMounted, watch, type Ref, type WatchSource } from "vue";
import { init, use, type EChartsCoreOption, type EChartsType } from "echarts/core";
import { BarChart, LineChart, PieChart } from "echarts/charts";
import { GridComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";

use([BarChart, LineChart, PieChart, GridComponent, TooltipComponent, CanvasRenderer]);

/**
 * One ECharts instance bound to a component-owned element. Options are rebuilt
 * inside the consuming component so theme CSS variables and locale changes are
 * read at render time; a ResizeObserver keeps canvas crisp on pane resizes.
 */
export function useUsageChart(
  el: Ref<HTMLElement | null>,
  buildOption: () => EChartsCoreOption,
  sources: WatchSource[],
): void {
  let chart: EChartsType | null = null;
  let observer: ResizeObserver | null = null;

  function render(): void {
    if (!el.value) return;
    if (!chart) chart = init(el.value);
    chart.setOption(buildOption(), { notMerge: true });
    chart.resize();
  }

  onMounted(async () => {
    await nextTick();
    render();
    if (el.value && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => chart?.resize());
      observer.observe(el.value);
    }
  });
  watch(sources, () => render(), { deep: true, flush: "post" });
  onBeforeUnmount(() => {
    observer?.disconnect();
    observer = null;
    chart?.dispose();
    chart = null;
  });
}

export function chartTooltipBase(colors: { surface: string; border: string; ink: string; font: string }): Record<string, unknown> {
  return {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    padding: [10, 12],
    textStyle: { color: colors.ink, fontSize: 12, fontFamily: colors.font },
    extraCssText: `box-shadow: 0 8px 24px rgba(28, 40, 66, 0.12); border-radius: 8px; font-family: ${colors.font}; white-space: nowrap;`,
    confine: true,
  };
}
