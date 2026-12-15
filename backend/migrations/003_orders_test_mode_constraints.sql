-- ZENVOVA Idempotent Orders Constraints Migration
-- Updates orders_payment_status_check and orders_status_check so TEST_MODE ('simulated')
-- and standardized order workflow statuses are accepted with full DB constraint enforcement.
-- Safe to execute multiple times in Supabase SQL Editor.

DO $$
BEGIN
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
            'unpaid',
            'pending',
            'paid',
            'simulated',
            'failed',
            'refunded',
            'pay_at_shop'
        )
    );

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'orders_status_check'
    ) THEN
        ALTER TABLE orders DROP CONSTRAINT orders_status_check;
    END IF;
END $$;

ALTER TABLE orders
    ADD CONSTRAINT orders_status_check
    CHECK (
        status IN (
            'draft',
            'confirmed',
            'printing',
            'ready_for_pickup',
            'completed',
            'cancelled',
            'DRAFT',
            'CONFIRMED',
            'PRINTING',
            'PRINTED — OUT FOR DELIVERY',
            'COLLECTED'
        )
    );
