import { requestV4 } from "./dashboard-v3.ts";
import type { UsageMode, UsagePage, UsageRange } from "./generated/dashboard-v4.ts";
import { usageQueryToRoute, type UsageQueryState } from "../domain/usage-analytics.ts";

/** Read-only usage analytics request. The backend aggregates logical requests. */
export function usageAnalyticsSearch(query: UsageQueryState): string {
  const params = new URLSearchParams();
  const route = usageQueryToRoute(query);
  for (const [key, value] of Object.entries(route)) params.set(key, value);
  return params.toString();
}

export function usageQueryPath(query: UsageQueryState): string {
  return `/pages/usage?${usageAnalyticsSearch(query)}`;
}

export function getUsageAnalytics(query: UsageQueryState, signal?: AbortSignal): Promise<UsagePage> {
  return requestV4<UsagePage>(usageQueryPath(query), { signal });
}

export type { UsageMode, UsagePage, UsageRange };
