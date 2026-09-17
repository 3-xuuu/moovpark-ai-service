ALTER TABLE ai_credit_events
    ADD COLUMN IF NOT EXISTS topup_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_credit_reservations
    ADD COLUMN IF NOT EXISTS topup_credits INTEGER NOT NULL DEFAULT 0
    CHECK (topup_credits >= 0 AND topup_credits <= credits);
