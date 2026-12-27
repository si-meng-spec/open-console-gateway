import assert from "node:assert/strict";
import test from "node:test";
import { enUSMessages } from "../i18n/messages/en-US.ts";
import {
  ACCOUNT_BILLING_PERIODS,
  ACCOUNT_BILLING_PERIOD_KEYS,
  DEFAULT_ACCOUNT_BILLING_PERIOD,
} from "./account-billing.ts";

test("account billing periods default to monthly and expose both label keys", () => {
  assert.equal(DEFAULT_ACCOUNT_BILLING_PERIOD, "monthly");
  assert.deepEqual([...ACCOUNT_BILLING_PERIODS], ["monthly", "yearly"]);
  for (const period of ACCOUNT_BILLING_PERIODS) {
    assert.ok(ACCOUNT_BILLING_PERIOD_KEYS[period] in enUSMessages);
  }
});
