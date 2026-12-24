import type { EChartsCoreOption } from "echarts/core";
import type { UsageMode } from "../../api/generated/dashboard-v4.ts";
import {
  formatBucketRange,
  formatBucketTick,
  formatUsagePercent,
  topUsageHours,
} from "../../domain/usage-analytics.ts";
import { formatTokens } from "../../utils/format.ts";
import type { UsageChartColors } from "./usageChartTheme.ts";

type TooltipParam = { dataIndex: number; seriesIndex: number };
type ParamInput = unknown;

function paramList(input: ParamInput): TooltipParam[] {
  return Array.isArray(input) ? input as TooltipParam[] : [];
}

export function escapeUsageHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function ttTitle(value: string): string {
  return `<div class="usage-tt-title">${escapeUsageHtml(value)}</div>`;
}

function ttRow(dotColor: string | null, name: string, value: string, valueTitle?: string): string {
  const dot = dotColor ? `<span class="usage-tt-dot" style="background:${escapeUsageHtml(dotColor)}"></span>` : "";
  const title = valueTitle ? ` title="${escapeUsageHtml(valueTitle)}"` : "";
  return `<div class="usage-tt-row"><span class="usage-tt-name">${dot}${escapeUsageHtml(name)}</span><span class="usage-tt-val"${title}>${escapeUsageHtml(value)}</span></div>`;
}

function ttTotal(name: string, value: string): string {
  return `<div class="usage-tt-row usage-tt-total"><span class="usage-tt-name">${escapeUsageHtml(name)}</span><span class="usage-tt-val">${escapeUsageHtml(value)}</span></div>`;
}

function tooltipBase(colors: UsageChartColors): Record<string, unknown> {
  return {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    padding: [10, 12],
    confine: true,
    textStyle: { color: colors.ink, fontSize: 12, fontFamily: colors.font },
    extraCssText: `box-shadow: 0 8px 24px rgba(28, 40, 66, 0.14); border-radius: 8px; max-width: 340px;`,
  };
}

function axisTooltip(colors: UsageChartColors): Record<string, unknown> {
  return {
    ...tooltipBase(colors),
    trigger: "axis",
    axisPointer: { type: "line", lineStyle: { color: colors.primary, type: "dashed", width: 1 } },
  };
}

function niceMax(value: number): number {
  if (value <= 0) return 1;
  const raw = value / 4;
  const exponent = Math.floor(Math.log(raw) / Math.LN10);
  const base = 10 ** exponent;
  const fraction = raw / base;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 3 ? 3 : fraction <= 4 ? 4 : fraction <= 5 ? 5 : fraction <= 6 ? 6 : fraction <= 8 ? 8 : 10;
  return nice * base * 4;
}

function compactAxis(value: number): string {
  if (value === 0) return "0";
  if (value >= 1_000_000_000) return `${Number((value / 1_000_000_000).toFixed(1))}B`;
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1000) return `${Number((value / 1000).toFixed(0))}K`;
  return String(Math.round(value));
}

export interface MiniTrendInput {
  values: number[];
  keyName: string;
  color: string;
  bucketStarts: string[];
  bucketSeconds: number;
  localeTag: string;
  colors: UsageChartColors;
}

export function usageMiniTrendOption(input: MiniTrendInput): EChartsCoreOption {
  const { values, bucketStarts, bucketSeconds, localeTag, colors } = input;
  const n = values.length;
  const mid = Math.floor((n - 1) / 2);
  const tickSet = new Set([0, mid, n - 1].filter((index) => index >= 0));
  const max = niceMax(Math.max(...values, 1));
  return {
    animationDuration: 280,
    textStyle: { fontFamily: colors.font },
    grid: { left: 18, right: 18, top: 8, bottom: 18 },
    tooltip: {
      ...axisTooltip(colors),
      formatter: (params: ParamInput) => {
        const index = paramList(params)[0]?.dataIndex ?? 0;
        if (!bucketStarts[index]) return "";
        return ttTitle(formatBucketRange(bucketStarts[index], bucketSeconds, localeTag)) + ttRow(input.color, input.keyName, formatTokens(values[index] ?? 0));
      },
    },
    xAxis: {
      type: "category", boundaryGap: false, data: bucketStarts.map((iso) => formatBucketTick(iso, bucketSeconds, localeTag)),
      axisLine: { show: true, lineStyle: { color: colors.border } }, axisTick: { show: false },
      axisLabel: { color: colors.subtle, fontSize: 10, fontFamily: colors.mono, margin: 8, interval: (index: number) => tickSet.has(index) },
    },
    yAxis: {
      type: "value", min: 0, max, interval: max, axisLabel: { show: false }, axisLine: { show: false }, axisTick: { show: false },
      splitLine: { show: true, lineStyle: { color: colors.divider } },
    },
    series: [{
      type: "line", data: values, symbol: "none", smooth: false,
      lineStyle: { color: input.color, width: 1.8, type: [6, 4] },
      itemStyle: { color: input.color }, emphasis: { disabled: true },
    }],
  };
}

export interface OverlaySeriesInput { name: string; color: string; values: number[] }

export function usageOverlayTrendOption(input: {
  mode: UsageMode;
  series: OverlaySeriesInput[];
  bucketStarts: string[];
  bucketSeconds: number;
  localeTag: string;
  colors: UsageChartColors;
  totalLabel: string;
}): EChartsCoreOption {
  const { series, bucketStarts, bucketSeconds, localeTag, colors } = input;
  const n = bucketStarts.length;
  const tickSet = new Set(Array.from({ length: 6 }, (_, index) => Math.round(index * (n - 1) / 5)).filter((index) => index >= 0));
  const maxValue = Math.max(...series.flatMap((item) => item.values), 1);
  const max = niceMax(maxValue);
  return {
    animationDuration: 300,
    textStyle: { fontFamily: colors.font },
    grid: { left: 60, right: 28, top: 20, bottom: 36 },
    tooltip: {
      ...axisTooltip(colors),
      formatter: (params: ParamInput) => {
        const list = paramList(params);
        const index = list[0]?.dataIndex ?? 0;
        if (!bucketStarts[index]) return "";
        const total = series.reduce((sum, item) => sum + (item.values[index] ?? 0), 0);
        const rows = series.map((item) => ttRow(item.color, item.name, formatTokens(item.values[index] ?? 0))).join("");
        return ttTitle(formatBucketRange(bucketStarts[index], bucketSeconds, localeTag)) + ttTotal(input.totalLabel, formatTokens(total)) + rows;
      },
    },
    xAxis: {
      type: "category", boundaryGap: false, data: bucketStarts.map((iso) => formatBucketTick(iso, bucketSeconds, localeTag)),
      axisLine: { show: true, lineStyle: { color: colors.border } }, axisTick: { show: false },
      axisLabel: { color: colors.subtle, fontSize: 11, fontFamily: colors.mono, margin: 12, interval: (index: number) => tickSet.has(index) },
    },
    yAxis: {
      type: "value", min: 0, max, interval: max / 4,
      axisLabel: { color: colors.subtle, fontSize: 11, fontFamily: colors.mono, formatter: (value: number) => compactAxis(value) },
      axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: true, lineStyle: { color: colors.divider } },
    },
    series: series.map((item, index) => ({
      name: item.name, type: "line", data: item.values, symbol: "none", smooth: false,
      lineStyle: {
        color: item.color, width: input.mode === "single" ? 2.2 : 2,
        type: input.mode === "compare" ? (index === 0 ? [7, 4] : [3, 4]) : [6, 4],
      },
      itemStyle: { color: item.color }, emphasis: { disabled: true },
    })),
  };
}

export interface HourSeriesInput { name: string; color: string; values: number[] }

export function usageHourlyOption(input: {
  mode: UsageMode;
  aggregateHours: number[];
  series: HourSeriesInput[];
  colors: UsageChartColors;
  tokensLabel: string;
}): EChartsCoreOption {
  const { colors, series } = input;
  const hourLabels = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"));
  let chartSeries: Record<string, unknown>[];
  if (input.mode === "compare") {
    chartSeries = series.slice(0, 2).map((item) => {
      const peak = new Set(topUsageHours(item.values));
      return {
        name: item.name, type: "bar", barWidth: "34%", barGap: "18%", itemStyle: { borderRadius: [3, 3, 0, 0] }, emphasis: { disabled: true },
        data: item.values.map((value, hour) => ({ value, itemStyle: { color: peak.has(hour) ? colors.peak : item.color } })),
      };
    });
  } else {
    const peak = new Set(topUsageHours(input.aggregateHours));
    chartSeries = [{
      name: input.tokensLabel, type: "bar", barWidth: "58%", itemStyle: { borderRadius: [3, 3, 0, 0] }, emphasis: { disabled: true },
      data: input.aggregateHours.map((value, hour) => ({ value, itemStyle: { color: peak.has(hour) ? colors.peak : colors.low } })),
    }];
  }
  return {
    animationDuration: 300,
    textStyle: { fontFamily: colors.font },
    grid: { left: 2, right: 2, top: 16, bottom: 26 },
    tooltip: {
      ...tooltipBase(colors), trigger: "axis", axisPointer: { type: "shadow", shadowStyle: { color: colorWithAlpha(colors.ink, 0.04) } },
      formatter: (params: ParamInput) => {
        const index = paramList(params)[0]?.dataIndex ?? 0;
        const title = `${hourLabels[index] ?? ""}:00–${hourLabels[(index + 1) % 24] ?? ""}:00`;
        const rows = input.mode === "compare"
          ? series.slice(0, 2).map((item) => ttRow(item.color, item.name, formatTokens(item.values[index] ?? 0))).join("")
          : ttRow(null, input.tokensLabel, formatTokens(input.aggregateHours[index] ?? 0));
        return ttTitle(title) + rows;
      },
    },
    xAxis: {
      type: "category", data: hourLabels, axisTick: { show: false },
      axisLine: { lineStyle: { color: colors.border } },
      axisLabel: { color: colors.subtle, fontSize: 10, fontFamily: colors.mono, margin: 10, interval: (index: number) => index % 3 === 0 },
    },
    yAxis: { type: "value", show: false },
    series: chartSeries,
  };
}

function colorWithAlpha(color: string, alpha: number): string {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return color;
  const hex = match[1];
  return `rgba(${parseInt(hex.slice(0, 2), 16)}, ${parseInt(hex.slice(2, 4), 16)}, ${parseInt(hex.slice(4, 6), 16)}, ${alpha})`;
}

export function usageWeekdayOption(input: {
  values: number[];
  labels: string[];
  colors: UsageChartColors;
  tokensLabel: string;
  shareLabel: string;
  localeTag: string;
}): EChartsCoreOption {
  const { values, labels, colors } = input;
  const total = values.reduce((sum, value) => sum + value, 0);
  const maxValue = Math.max(...values, 0);
  const top = values.indexOf(maxValue);
  return {
    animationDuration: 300,
    textStyle: { fontFamily: colors.font },
    grid: { left: 2, right: 2, top: 6, bottom: 22 },
    tooltip: {
      ...tooltipBase(colors), trigger: "axis", axisPointer: { type: "shadow", shadowStyle: { color: colorWithAlpha(colors.ink, 0.04) } },
      formatter: (params: ParamInput) => {
        const index = paramList(params)[0]?.dataIndex ?? 0;
        const value = values[index] ?? 0;
        return ttTitle(labels[index] ?? "") + ttRow(null, input.tokensLabel, formatTokens(value)) + ttRow(null, input.shareLabel, formatUsagePercent(total > 0 ? value / total : 0));
      },
    },
    xAxis: { type: "category", data: labels, axisTick: { show: false }, axisLine: { show: false }, axisLabel: { color: colors.subtle, fontSize: 10, margin: 8 } },
    yAxis: { type: "value", show: false },
    series: [{
      type: "bar", barWidth: "72%", itemStyle: { borderRadius: [2, 2, 0, 0] }, emphasis: { disabled: true },
      data: values.map((value, index) => ({ value, itemStyle: { color: index === top && maxValue > 0 ? colors.peak : colors.weekdayLow } })),
    }],
  };
}

export interface PieItemInput { label: string; value: number; color: string }

export function usagePieOption(input: { items: PieItemInput[]; colors: UsageChartColors; percentileLabel: string }): EChartsCoreOption {
  const { items, colors } = input;
  const total = items.reduce((sum, item) => sum + item.value, 0);
  return {
    animationDuration: 300,
    textStyle: { fontFamily: colors.font },
    tooltip: {
      ...tooltipBase(colors), trigger: "item",
      formatter: (params: ParamInput) => {
        const raw = Array.isArray(params) ? params[0] : params;
        const itemIndex = (raw as { dataIndex?: number } | undefined)?.dataIndex ?? 0;
        const item = items[itemIndex];
        if (!item) return "";
        const share = total > 0 ? item.value / total : 0;
        return ttTitle(item.label) + ttRow(item.color, formatTokens(item.value), `${formatUsagePercent(share)} · ${input.percentileLabel}`);
      },
    },
    series: [{
      type: "pie", radius: "86%", center: ["50%", "50%"], minAngle: 2, startAngle: 90,
      label: { show: false }, labelLine: { show: false },
      itemStyle: { borderColor: colors.surface, borderWidth: 1.5 },
      emphasis: { scale: true, scaleSize: 4 },
      data: items.map((item) => ({ name: item.label, value: item.value, itemStyle: { color: item.color } })),
    }],
  };
}
