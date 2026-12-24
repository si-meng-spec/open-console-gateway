[简体中文](key-usage-analytics.zh-CN.md)

# Key Usage Analytics

Open **Usage Analytics** directly in the sidebar between Logs and Settings (route `/usage`) to see how each receiving Key uses Tokens over time. Every number comes from real logical-request logs; no sample Keys, masks, or timestamps are generated.

## Views And Ranges

- **All Keys** is the aggregate view, with a ranking, per-Key trend cards, and the combined usage rhythm and model mix. Selecting a Key in the ranking opens its single-Key view.
- **Single Key** shows the metrics, trend, usage patterns, model mix, snapshot and automatic notes for one Key.
- **Compare two Keys** shows A/B values side by side, two model pies, a comparison table and the shared pricing-window summary.
- Ranges are last 24 hours, 3 days, 7 days, 30 days, 3 months, or all history. Every range except all history compares with the immediately preceding window of the same length. All history shows “All history” for period change.
- The selected range, mode and Keys live in the URL query, so a refresh or deep link keeps the view.

## Aggregation Definitions

- One row is one logical request from the persisted logical-request read model. Retries of the same request are not counted again. Tokens, cached Tokens and attempt count come from the logical request across its attempts; status and duration come from the newest attempt.
- **Tokens** = input Tokens + output Tokens. Cached Tokens are already part of input and are not added again.
- **Requests** counts logical requests, including failed requests.
- **Cache hit rate** = cached Tokens / input Tokens.
- **Success rate** = successful logical requests / all logical requests. Streaming, outcome unknown, cancelled, client errors and errors count as not successful in the denominator.
- **Average response** = sum of recorded durations / count of logical requests with a recorded duration. Missing durations are not treated as zero and are not included.
- **Average per request** = Tokens / requests. **Daily average Tokens** = Tokens / active days. **Active days** counts distinct Beijing calendar dates with at least one logical request.
- All period-over-period percentages are relative changes: `(current − previous) / previous`. A comparison table's “A vs B” percentage uses B as the base. Ratios use `×`; response-time differences are shown as time differences, not percentages. No “percentage points” or absolute percentage-point wording is used.

## DeepSeek Pricing Windows

The **Usage by pricing window** panel uses the DeepSeek schedule: Beijing time (UTC+8), Monday through Friday 09:00–12:00 and 14:00–18:00 are peak; weekends and Chinese statutory holidays are low-peak all day. The split applies to **all Tokens**, not only DeepSeek models, and is based on the logical request timestamp. Peak/low Tokens, their shares, and peak request counts/shares are shown.

The build embeds the State Council holiday schedules for 2025 and 2026. If a range includes a year outside that calendar, the page says so: those dates use only the weekday/weekend rule. The page does not estimate cost or pricing, and no cost or saved-money statistic is produced.

## Usage Rhythm And Model Mix

- **Usage patterns** plots Tokens by Beijing hour of day and by weekday. Orange marks the top three used hours and the highest weekday; this is a usage peak and is not the DeepSeek pricing peak. “Usual hours” means the three most-used Beijing hours in the selected range.
- **Model mix** shows the Token share of each model. Models smaller than 2% are grouped into “Other (model names)” using their raw model names; long labels are truncated with the full name available on hover. Compare mode selects the “Other” membership from the combined A+B share so both pies stay aligned.
- **All Keys** shows at most six per-Key trend cards per page with independent Y-axes. Paging slides horizontally while the panel height stays fixed; only pages participating in the current slide keep chart instances alive.
- **Worth noting** generates three or four notes from the current view (top Key share, cache spread, usage rhythm, period change, models or response comparison). Empty ranges explain that there are no requests instead of inventing data.

## Export And Appearance

- **Export CSV** downloads the current view with eleven columns: Key, Tokens, Requests, Cache hit rate, Success rate, Avg response (ms), Usual hours, Top model, Peak Tokens, Low-peak Tokens, and Peak share. Header text follows the active UI language; the default zh-CN header is `Key, Token 数, 请求数, 缓存命中率, 成功率, 平均响应(ms), 常用时段, 最常用模型, 高峰 Tokens, 低峰 Tokens, 高峰占比`. Quoted fields follow CSV escaping and the file is UTF-8 with BOM. There is no cost column.
- Charts use ECharts and read the dashboard's active theme colors; light, dark and accent themes remain readable. The page is responsive, with horizontally scrollable chart areas on narrow screens and horizontally scrollable tables where needed.
- All data is aggregated by the read-only V4 endpoint `/dashboard/api/v4/pages/usage`; the browser does not download raw logs.

[User guide index](../USER.md) · [English](key-usage-analytics.md) · [Documentation index](../README.md)
