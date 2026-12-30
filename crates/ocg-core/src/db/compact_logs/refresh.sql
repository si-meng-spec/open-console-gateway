-- __GROUP__ is the old or new generated text key. The request group is
-- evicted only after the last attempt is gone, including after an ID edit.
DELETE FROM request_log_headers
 WHERE request_key = (SELECT id FROM request_log_groups WHERE value = __GROUP__);
DELETE FROM request_log_attempt_facets
 WHERE request_key = (SELECT id FROM request_log_groups WHERE value = __GROUP__);

DELETE FROM request_log_groups
 WHERE value = __GROUP__
 AND NOT EXISTS (SELECT 1 FROM forward_logs WHERE request_group_key = __GROUP__);
INSERT INTO request_log_groups(value)
 SELECT __GROUP__ WHERE EXISTS (SELECT 1 FROM forward_logs WHERE request_group_key = __GROUP__)
 ON CONFLICT(value) DO NOTHING;

INSERT INTO request_log_headers (
    request_key, timestamp, logical_status, http_status, model, requested_model,
    resolved_alias, upstream_model, duration_ms, request_id, is_legacy, client_key_id,
    client_key_name, provider_id, account_id, account_name, route_account_id,
    credential_account_id, route, recorded_row_count, attempt_count, prompt_tokens,
    completion_tokens, cached_tokens
)
WITH newest AS (
    SELECT f.*, (SELECT value FROM log_strings WHERE id=f.status) AS outcome
    FROM forward_logs f WHERE request_group_key = __GROUP__
    ORDER BY COALESCE(attempt, -1) DESC, timestamp DESC, id DESC LIMIT 1
), agg AS (
    SELECT COUNT(*) AS row_count,
           COALESCE(SUM(CASE
               WHEN attempt = 0 THEN 0
               WHEN attempt IS NOT NULL AND account_id = '' AND route = '' THEN 0
               WHEN error_source = 'gateway' AND error_stage IN (
                   'credential', 'local_policy_skip', 'recovery_capacity',
                   'resource_wait', 'request_budget'
               ) THEN 0
               ELSE 1
           END), 0) AS attempts,
           COALESCE(SUM(prompt_tokens), 0) AS prompt,
           COALESCE(SUM(completion_tokens), 0) AS completion,
           COALESCE(SUM(cached_tokens), 0) AS cached
    FROM forward_log_text WHERE request_group_key = __GROUP__
)
SELECT (SELECT id FROM request_log_groups WHERE value = __GROUP__),
       timestamp,
       CASE WHEN outcome = 'success' OR outcome LIKE 'success\_%' ESCAPE '\'
            THEN 'success' ELSE outcome END,
       http_status, model, NULLIF(requested_model, e.id),
       NULLIF(resolved_alias, e.id), NULLIF(upstream_model, e.id), duration_ms,
       CASE WHEN request_group_key LIKE 'request:%' THEN request_id END,
       CASE WHEN request_group_key LIKE 'legacy:%' THEN 1 ELSE 0 END,
       client_key_id, client_key_name, provider_id, account_id, account_name,
       route_account_id, credential_account_id, route, row_count, attempts, prompt, completion, cached
FROM newest CROSS JOIN agg LEFT JOIN log_strings e ON e.value = '';

INSERT INTO request_log_attempt_facets (
    request_key, forward_log_id, client_key_id, provider_id, account_id,
    route_account_id, credential_account_id, request_id, model, requested_model,
    resolved_alias, upstream_model
)
SELECT (SELECT id FROM request_log_groups WHERE value = __GROUP__),
       id, client_key_id, provider_id, account_id,
       route_account_id, credential_account_id, request_id, model, requested_model,
       resolved_alias, upstream_model
FROM forward_logs WHERE request_group_key = __GROUP__;
