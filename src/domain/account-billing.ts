import type { AccountBillingPeriod } from "../api/dashboard.ts";
import type { MessageKey } from "../i18n/index.ts";

export const DEFAULT_ACCOUNT_BILLING_PERIOD: AccountBillingPeriod = "monthly";

export const ACCOUNT_BILLING_PERIODS = ["monthly", "yearly"] as const satisfies readonly AccountBillingPeriod[];

export const ACCOUNT_BILLING_PERIOD_KEYS: Record<AccountBillingPeriod, MessageKey> = {
  monthly: "月付",
  yearly: "年付",
};
