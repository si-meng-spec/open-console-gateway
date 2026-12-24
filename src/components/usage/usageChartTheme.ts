import { CHART_PALETTE } from "../../theme.ts";

export interface UsageChartColors {
  ink: string;
  muted: string;
  subtle: string;
  border: string;
  divider: string;
  surface: string;
  surfaceSunken: string;
  primary: string;
  primarySoft: string;
  warning: string;
  warningSoft: string;
  success: string;
  error: string;
  neutral: string;
  series: string[];
  peak: string;
  low: string;
  weekdayLow: string;
  font: string;
  mono: string;
}

const EXTRA_SERIES = [
  "#4A6FA5", "#9B4D8E", "#2E7D6B", "#C9772A", "#5B6EC9", "#B0477A", "#3D7F98", "#7A6A3A",
  "#6A7F99", "#8B5C3B", "#377D8D", "#9A6B2F",
];

function readCss(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

export function colorWithAlpha(color: string, alpha: number): string {
  const value = color.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(value);
  const long = /^#([0-9a-f]{6})$/i.exec(value);
  if (!short && !long) return value;
  const hex = short ? short[1].split("").map((char) => char + char).join("") : long![1];
  return `rgba(${parseInt(hex.slice(0, 2), 16)}, ${parseInt(hex.slice(2, 4), 16)}, ${parseInt(hex.slice(4, 6), 16)}, ${alpha})`;
}

/** Resolved theme colors for canvas charts. CSS variables cannot be used by ECharts canvas directly. */
export function usageChartColors(): UsageChartColors {
  const primary = readCss("--ocg-primary", "#0967D2");
  const resolvedPalette = [...CHART_PALETTE, ...EXTRA_SERIES].map((color, index) => {
    if (!color.startsWith("var(")) return color;
    return readCss(color.slice(4, -1), index === 0 ? primary : "#7B7987");
  });
  // Avoid duplicate primary entries when the theme accent equals a fixed palette hue.
  const series = Array.from(new Set(resolvedPalette));
  const warning = readCss("--ocg-warning", "#8A4D00");
  return {
    ink: readCss("--ocg-ink", "#1B2430"),
    muted: readCss("--ocg-muted", "#566171"),
    subtle: readCss("--ocg-subtle", "#657080"),
    border: readCss("--ocg-border", "#DFE5ED"),
    divider: readCss("--ocg-divider", "#E9EDF3"),
    surface: readCss("--ocg-surface", "#FFFFFF"),
    surfaceSunken: readCss("--ocg-surface-sunken", "#F3F5F8"),
    primary,
    primarySoft: readCss("--ocg-primary-soft", "#E8F3FF"),
    warning,
    warningSoft: readCss("--ocg-warning-soft", "#FFF2E2"),
    success: readCss("--ocg-success", "#0B6844"),
    error: readCss("--ocg-error", "#A92742"),
    neutral: "#7B7987",
    series,
    peak: warning,
    low: colorWithAlpha(primary, 0.32),
    weekdayLow: colorWithAlpha(primary, 0.23),
    font: readCss("--ocg-font-ui", "system-ui, sans-serif"),
    mono: readCss("--ocg-font-mono", "ui-monospace, monospace"),
  };
}

/** Stable palette assignment by the sorted Key-option order, independent of current range usage. */
export function usageReadableText(color: string): string {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return "#FFFFFF";
  const value = parseInt(match[1], 16);
  const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return luminance > 0.42 ? "#10151C" : "#FFFFFF";
}

export function usageKeyColor(keyId: string, keyOptions: readonly { id: string }[], colors: UsageChartColors, unattributedId: string): string {
  if (keyId === unattributedId) return colors.neutral;
  const index = keyOptions.findIndex((option) => option.id === keyId);
  return colors.series[(index >= 0 ? index : hashString(keyId)) % colors.series.length];
}

export function usageModelColor(model: string, colors: UsageChartColors): string {
  if (model === "__other__") return colors.neutral;
  return colors.series[hashString(model) % colors.series.length];
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export const USAGE_CHART_FONT_SIZE = 11;
