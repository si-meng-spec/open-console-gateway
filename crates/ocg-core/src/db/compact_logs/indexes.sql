CREATE INDEX idx_forward_logs_time ON forward_logs(timestamp);
CREATE INDEX idx_forward_logs_account ON forward_logs(account_id);
CREATE INDEX idx_forward_logs_model ON forward_logs(model);
CREATE INDEX idx_forward_logs_status ON forward_logs(status);
CREATE INDEX idx_forward_logs_time_instant ON forward_logs(julianday(timestamp));
CREATE INDEX idx_forward_logs_request_id ON forward_logs(request_id);
CREATE INDEX idx_forward_logs_route_account ON forward_logs(route_account_id);
CREATE INDEX idx_forward_logs_provider ON forward_logs(provider_id);
CREATE INDEX idx_forward_logs_client_key_group ON forward_logs(client_key_id, request_group_key);
CREATE INDEX forward_logs_pending_credits
    ON forward_logs(json_extract(credit_receipt_json,'$.attempt.credentialId'),
                    json_extract(credit_receipt_json,'$.attempt.meterId'))
    WHERE credit_receipt_json IS NOT NULL AND json_extract(credit_receipt_json,'$.phase')='pending';
CREATE INDEX idx_forward_logs_key_summary ON forward_logs(
    client_key_id, julianday(timestamp), prompt_tokens, completion_tokens, cached_tokens, cost_state, cost
);
