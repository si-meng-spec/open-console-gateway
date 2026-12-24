import { defineStore } from "pinia";
import { ref, shallowRef } from "vue";
import type { UsagePage } from "../api/generated/dashboard-v4.ts";
import { getUsageAnalytics } from "../api/usage-analytics.ts";
import { usageQueryKey, type UsageQueryState } from "../domain/usage-analytics.ts";

/**
 * Single owner of the Usage analytics page snapshot. Requests are generation
 * guarded so a slow old range/mode can never overwrite a newer selection.
 * Revalidating the same query keeps the previous snapshot rendered.
 */
export const useUsageAnalyticsStore = defineStore("usageAnalytics", () => {
  const page = shallowRef<UsagePage | null>(null);
  const dataKey = ref<string | null>(null);
  const loading = ref(false);
  const error = shallowRef<unknown>(null);
  let generation = 0;
  let activeController: AbortController | null = null;

  async function load(query: UsageQueryState): Promise<void> {
    const key = usageQueryKey(query);
    const current = ++generation;
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    loading.value = true;
    error.value = null;
    try {
      const result = await getUsageAnalytics(query, controller.signal);
      if (current !== generation || controller.signal.aborted) return;
      page.value = result;
      dataKey.value = key;
    } catch (cause) {
      if (current !== generation || controller.signal.aborted) return;
      error.value = cause;
    } finally {
      if (current === generation) loading.value = false;
    }
  }

  function reset(): void {
    generation += 1;
    activeController?.abort();
    activeController = null;
    page.value = null;
    dataKey.value = null;
    loading.value = false;
    error.value = null;
  }

  return { page, dataKey, loading, error, load, reset };
});
