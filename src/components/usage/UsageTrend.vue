<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import type { UsageKey, UsageKeyOption, UsageMode, UsageRangeInfo, UsageSummary } from "../../api/generated/dashboard-v4.ts";
import {
  USAGE_RANGE_SUB_KEYS,
  USAGE_TREND_PAGE_SIZE,
  USAGE_UNATTRIBUTED_KEY_ID,
  formatUsagePercent,
  rangeCaption,
  trendPageCount,
  trendPageSlice,
} from "../../domain/usage-analytics.ts";
import { locale, t } from "../../i18n/index.ts";
import { formatTokens } from "../../utils/format.ts";
import type { OverlaySeriesInput } from "./usageChartOptions.ts";
import { usageChartColors, usageKeyColor } from "./usageChartTheme.ts";
import UsageMiniChart from "./UsageMiniChart.vue";
import UsageOverlayChart from "./UsageOverlayChart.vue";

const props = defineProps<{
  mode: UsageMode;
  range: UsageRangeInfo;
  keys: UsageKey[];
  keyOptions: UsageKeyOption[];
  summary: UsageSummary;
}>();

const colors = computed(() => usageChartColors());
const currentPage = ref(0);
const renderedPages = ref<number[]>([0]);
let navSeq = 0;
let cleanupTimer: ReturnType<typeof setTimeout> | null = null;

const pages = computed(() => {
  const pageCount = trendPageCount(props.keys.length);
  return Array.from({ length: pageCount }, (_, index) => trendPageSlice(props.keys, index));
});
const rangeSubtitle = computed(() => `${t(USAGE_RANGE_SUB_KEYS[props.range.range])} · ${rangeCaption(props.range, locale.value)}`);
const totalTokens = computed(() => props.summary.tokens);
const overlaySeries = computed<OverlaySeriesInput[]>(() => props.keys.slice(0, 2).map((key) => ({
  name: key.name,
  color: usageKeyColor(key.id, props.keyOptions, colors.value, USAGE_UNATTRIBUTED_KEY_ID),
  values: key.trend,
})));
const hasBuckets = computed(() => props.range.bucketStarts.length > 0);
const hasKeys = computed(() => props.keys.length > 0);

function keyColor(key: UsageKey): string {
  return usageKeyColor(key.id, props.keyOptions, colors.value, USAGE_UNATTRIBUTED_KEY_ID);
}
function keyShare(key: UsageKey): string {
  return formatUsagePercent(totalTokens.value > 0 ? key.summary.tokens / totalTokens.value : 0, 1);
}
function peakShare(summary: UsageSummary): string {
  return formatUsagePercent(summary.tokens > 0 ? summary.peakTokens / summary.tokens : 0, 1);
}
function lowShare(summary: UsageSummary): string {
  return formatUsagePercent(summary.tokens > 0 ? summary.lowTokens / summary.tokens : 0, 1);
}

function resetTrend(): void {
  navSeq += 1;
  if (cleanupTimer) { clearTimeout(cleanupTimer); cleanupTimer = null; }
  currentPage.value = 0;
  renderedPages.value = [0];
}

async function goPage(target: number): Promise<void> {
  const pageCount = pages.value.length;
  if (pageCount === 0) return;
  const next = Math.max(0, Math.min(pageCount - 1, target));
  if (next === currentPage.value) return;
  const token = ++navSeq;
  if (!renderedPages.value.includes(next)) renderedPages.value = [...renderedPages.value, next];
  await nextTick();
  if (token !== navSeq) return;
  currentPage.value = next;
  if (cleanupTimer) clearTimeout(cleanupTimer);
  cleanupTimer = setTimeout(() => {
    if (currentPage.value === next) renderedPages.value = [next];
    cleanupTimer = null;
  }, 380);
}

watch(() => props.keys, resetTrend);
onBeforeUnmount(() => {
  navSeq += 1;
  if (cleanupTimer) clearTimeout(cleanupTimer);
});
</script>

<template>
  <section class="usage-panel usage-trend-panel" :aria-labelledby="'usage-trend-title'">
    <div class="usage-trend-head">
      <div class="usage-trend-heading">
        <h2 id="usage-trend-title" class="usage-panel-title">{{ t("Token 走势") }}</h2>
        <p class="usage-panel-sub">{{ rangeSubtitle }}</p>
      </div>
      <div v-if="mode === 'all'" class="usage-trend-legend" :aria-label="t('趋势图图例')">
        <span class="usage-panel-sub">{{ t("各 Key 独立纵轴 · 悬浮查看分桶") }}</span>
      </div>
      <div v-else class="usage-trend-legend" :aria-label="t('趋势图图例')">
        <span v-for="key in keys.slice(0, 2)" :key="key.id" class="usage-legend-item">
          <span class="usage-legend-dot" :style="{ background: keyColor(key) }"></span>{{ key.name }}
        </span>
      </div>
    </div>

    <div v-if="mode === 'all'" class="usage-trend-scroll">
      <div v-if="hasKeys">
        <div class="usage-trend-viewport">
          <div class="usage-trend-track" :style="{ transform: `translateX(-${currentPage * 100}%)` }">
            <div
              v-for="(pageKeys, pageIndex) in pages"
              :key="pageIndex"
              class="usage-trend-page"
              :aria-hidden="pageIndex !== currentPage"
              :inert="pageIndex !== currentPage"
            >
              <div class="usage-trend-small-grid">
                <div v-for="key in pageKeys" :key="key.id" class="usage-trend-small">
                  <div class="usage-trend-small-head">
                    <span class="usage-trend-small-name" :title="key.name">
                      <span class="usage-mini-dot" :style="{ background: keyColor(key) }"></span>
                      <span class="usage-trend-small-name-text">{{ key.name }}</span>
                    </span>
                    <span class="usage-trend-small-total">{{ formatTokens(key.summary.tokens) }}<small>{{ keyShare(key) }}</small></span>
                  </div>
                  <div class="usage-trend-small-chart">
                    <UsageMiniChart
                      v-if="renderedPages.includes(pageIndex)"
                      :values="key.trend"
                      :key-name="key.name"
                      :color="keyColor(key)"
                      :bucket-starts="range.bucketStarts"
                      :bucket-seconds="range.bucketSeconds"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div v-if="pages.length > 1" class="usage-trend-pager" aria-live="polite">
          <span class="usage-pager-info">{{ t("全部 Key · 共 {count} 个 · 每页最多 {size} 个 · 第 {page} / {pages} 页", { count: keys.length, size: USAGE_TREND_PAGE_SIZE, page: currentPage + 1, pages: pages.length }) }}</span>
          <div class="usage-pager-controls">
            <button class="usage-pager-btn usage-pager-step" type="button" :disabled="currentPage <= 0" :aria-label="t('上一页')" @click="goPage(currentPage - 1)">{{ t("上一页") }}</button>
            <button
              v-for="(_, pageIndex) in pages"
              :key="pageIndex"
              class="usage-pager-btn"
              type="button"
              :aria-current="pageIndex === currentPage ? 'page' : undefined"
              :aria-label="t('第 {page} 页', { page: pageIndex + 1 })"
              @click="goPage(pageIndex)"
            >{{ pageIndex + 1 }}</button>
            <button class="usage-pager-btn usage-pager-step" type="button" :disabled="currentPage >= pages.length - 1" :aria-label="t('下一页')" @click="goPage(currentPage + 1)">{{ t("下一页") }}</button>
          </div>
        </div>
      </div>
      <div v-else class="usage-empty">{{ t("当前范围暂无请求记录") }}</div>
    </div>
    <div v-else class="usage-trend-scroll">
      <UsageOverlayChart v-if="hasKeys && hasBuckets" :mode="mode" :series="overlaySeries" :bucket-starts="range.bucketStarts" :bucket-seconds="range.bucketSeconds" />
      <div v-else class="usage-empty">{{ t("当前范围暂无请求记录") }}</div>
    </div>

    <div class="usage-trend-pricing" aria-live="polite">
      <template v-if="mode === 'compare'">
        <span v-for="(key, index) in keys.slice(0, 2)" :key="key.id" class="usage-trend-pricing-item">
          <span class="usage-mini-dot" :style="{ background: keyColor(key) }"></span>{{ index === 0 ? "A" : "B" }} {{ t("高峰") }} <strong>{{ formatTokens(key.summary.peakTokens) }}</strong>
          <span class="usage-pricing-pct">{{ peakShare(key.summary) }}</span>
          <span class="usage-pricing-pct">· {{ t("低峰") }} {{ formatTokens(key.summary.lowTokens) }} {{ lowShare(key.summary) }}</span>
        </span>
        <span class="usage-trend-pricing-note">{{ t("高峰：工作日 09–12 / 14–18，法定节假日除外") }}</span>
      </template>
      <template v-else>
        <span class="usage-trend-pricing-item usage-trend-pricing-item--peak">
          <span class="usage-mini-dot" :style="{ background: colors.peak }"></span>{{ t("高峰") }} <strong>{{ formatTokens(summary.peakTokens) }}</strong><span class="usage-pricing-pct">{{ peakShare(summary) }}</span>
        </span>
        <span class="usage-trend-pricing-item">
          <span class="usage-mini-dot" :style="{ background: colors.low }"></span>{{ t("低峰") }} <strong>{{ formatTokens(summary.lowTokens) }}</strong><span class="usage-pricing-pct">{{ lowShare(summary) }}</span>
        </span>
        <span class="usage-trend-pricing-note">{{ t("按北京时间工作日 09–12、14–18；周末及法定节假日全低峰") }}</span>
      </template>
    </div>
  </section>
</template>
