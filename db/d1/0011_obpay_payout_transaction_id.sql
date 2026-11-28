-- Persist the provider's immutable payout transaction identifier for reconciliation and audit.
ALTER TABLE withdrawal_requests ADD COLUMN provider_transaction_id TEXT;
