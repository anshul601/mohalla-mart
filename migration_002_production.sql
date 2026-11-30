-- Safe to run on a new or existing database (idempotent).
BEGIN;
CREATE TABLE IF NOT EXISTS otp_codes (
  id BIGSERIAL PRIMARY KEY, phone VARCHAR(15) NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('register','reset')),
  code_hash TEXT NOT NULL, attempts SMALLINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL, consumed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_otp_phone ON otp_codes(phone, created_at DESC);
ALTER TABLE users    ADD COLUMN IF NOT EXISTS pwd_changed_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE payments ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT, ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT;
CREATE INDEX IF NOT EXISTS idx_pay_rzp ON payments(razorpay_order_id);
COMMIT;
