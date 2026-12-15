-- XENOVA Smart Xerox Shop - Idempotent Core Migration
-- Safe to run multiple times in Supabase SQL Editor.

-- 1. Shop Availability Settings (OPEN / CLOSED)
CREATE TABLE IF NOT EXISTS shop_settings (
    id TEXT PRIMARY KEY DEFAULT 'default',
    is_open BOOLEAN NOT NULL DEFAULT true,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by TEXT
);

INSERT INTO shop_settings (id, is_open)
VALUES ('default', true)
ON CONFLICT (id) DO NOTHING;

-- 2. Dynamic Pricing Configuration
CREATE TABLE IF NOT EXISTS pricing_config (
    id TEXT PRIMARY KEY DEFAULT 'active',
    rates JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by TEXT
);

INSERT INTO pricing_config (id, rates)
VALUES (
    'active',
    '{
        "printing": {
            "A4": {
                "bw": {"single": 2, "double": 3},
                "colour": {"single": 10, "double": 15}
            },
            "A3": {
                "bw": {"single": 5, "double": 7},
                "colour": {"single": 20, "double": 30}
            }
        },
        "finishing": {
            "none": 0,
            "single_staple": 0,
            "three_staples": 5,
            "soft_binding": 30,
            "spiral_binding": 60
        }
    }'::jsonb
)
ON CONFLICT (id) DO NOTHING;

-- 3. Orders table extensions (idempotent)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT DEFAULT 'unpaid';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT DEFAULT 'pay_at_shop';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_simulated BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS amount_paise BIGINT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS price_snapshot JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS original_filename TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS final_pdf_path TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS special_instructions TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS collected_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ready_for_delivery_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bill_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bill_generated_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bill_data JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS otp_hash TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS otp_salt TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS otp_expires_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS otp_attempts INTEGER DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS otp_max_attempts INTEGER DEFAULT 5;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS otp_verified_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS otp_regen_count INTEGER DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS otp_last_sent_at TIMESTAMPTZ;

-- 4. Bills table (one bill per order)
CREATE TABLE IF NOT EXISTS bills (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id TEXT NOT NULL UNIQUE,
    bill_number TEXT NOT NULL UNIQUE,
    student_id TEXT NOT NULL,
    payment_method TEXT,
    is_simulated BOOLEAN NOT NULL DEFAULT false,
    bill_data JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE bills ADD COLUMN IF NOT EXISTS payment_method TEXT;
ALTER TABLE bills ADD COLUMN IF NOT EXISTS is_simulated BOOLEAN NOT NULL DEFAULT false;

-- 5. Audit logs for shopkeeper actions
CREATE TABLE IF NOT EXISTS audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_id TEXT NOT NULL,
    actor_role TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT,
    details JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 6. Student notifications (idempotent per order + event_type)
CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    order_code TEXT,
    event_type TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    is_read BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (order_id, event_type)
);

CREATE INDEX IF NOT EXISTS idx_notifications_student_id ON notifications (student_id);

-- 6. Useful indexes & status constraint cleanup
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'orders_status_check'
    ) THEN
        ALTER TABLE orders DROP CONSTRAINT orders_status_check;
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'orders_payment_status_check'
    ) THEN
        ALTER TABLE orders DROP CONSTRAINT orders_payment_status_check;
    END IF;
END $$;

ALTER TABLE orders
    ADD CONSTRAINT orders_payment_status_check
    CHECK (
        payment_status IS NULL OR payment_status IN (
            'unpaid', 'pending', 'paid', 'simulated', 'failed', 'refunded', 'pay_at_shop'
        )
    );

ALTER TABLE orders
    ADD CONSTRAINT orders_status_check
    CHECK (
        status IN (
            'draft', 'confirmed', 'printing', 'ready_for_pickup', 'completed', 'cancelled',
            'DRAFT', 'CONFIRMED', 'PRINTING', 'PRINTED — OUT FOR DELIVERY', 'COLLECTED'
        )
    );

CREATE INDEX IF NOT EXISTS idx_orders_student_id ON orders (student_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_order_code ON orders (order_code);
CREATE INDEX IF NOT EXISTS idx_bills_order_id ON bills (order_id);
CREATE INDEX IF NOT EXISTS idx_bills_student_id ON bills (student_id);
