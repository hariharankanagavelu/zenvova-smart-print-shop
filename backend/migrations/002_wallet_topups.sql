-- ZENVOVA Student Wallet Top-Up Migration (Idempotent)
-- Reuses existing student_wallets and wallet_transactions tables.
-- Safe to execute multiple times in Supabase SQL Editor.

-- 1. Enforce idempotency on wallet_transactions when idempotency_key is provided
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_transactions_wallet_idempotency
    ON wallet_transactions (wallet_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- 2. Payment session table for wallet top-ups (QR, Razorpay Checkout, Test Mode)
CREATE TABLE IF NOT EXISTS wallet_topup_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id UUID NOT NULL,
    wallet_id UUID REFERENCES student_wallets(id) ON DELETE CASCADE,
    amount_paise BIGINT NOT NULL CHECK (amount_paise >= 100 AND amount_paise <= 1000000),
    payment_method TEXT NOT NULL,
    is_simulated BOOLEAN NOT NULL DEFAULT false,
    status TEXT NOT NULL DEFAULT 'pending',
    razorpay_order_id TEXT UNIQUE,
    razorpay_payment_id TEXT,
    razorpay_qr_code_id TEXT UNIQUE,
    image_url TEXT,
    expires_at TIMESTAMPTZ,
    idempotency_key TEXT NOT NULL UNIQUE,
    transaction_ref TEXT,
    credited_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wallet_topup_sessions_student_id
    ON wallet_topup_sessions (student_id);

-- 3. Atomic RPC to credit an authenticated student's wallet once per idempotency_key
CREATE OR REPLACE FUNCTION wallet_credit_topup(
    p_student_id UUID,
    p_amount_paise BIGINT,
    p_source TEXT,
    p_idempotency_key TEXT,
    p_description TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_wallet student_wallets%ROWTYPE;
    v_existing wallet_transactions%ROWTYPE;
    v_new_balance BIGINT;
    v_tx_id UUID;
BEGIN
    IF p_amount_paise IS NULL OR p_amount_paise < 100 OR p_amount_paise > 1000000 THEN
        RAISE EXCEPTION 'Top-up amount must be between 100 and 1000000 paise.';
    END IF;

    IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) < 4 THEN
        RAISE EXCEPTION 'A valid idempotency key is required.';
    END IF;

    INSERT INTO student_wallets (student_id, balance_paise)
    VALUES (p_student_id, 0)
    ON CONFLICT (student_id) DO NOTHING;

    SELECT * INTO v_wallet
    FROM student_wallets
    WHERE student_id = p_student_id
    FOR UPDATE;

    SELECT * INTO v_existing
    FROM wallet_transactions
    WHERE wallet_id = v_wallet.id
      AND idempotency_key = p_idempotency_key
    LIMIT 1;

    IF FOUND THEN
        RETURN jsonb_build_object(
            'wallet_id', v_wallet.id,
            'transaction_id', v_existing.id,
            'balance_paise', v_wallet.balance_paise,
            'amount_paise', v_existing.amount_paise,
            'source', v_existing.source,
            'already_credited', true
        );
    END IF;

    v_new_balance := v_wallet.balance_paise + p_amount_paise;

    UPDATE student_wallets
    SET balance_paise = v_new_balance,
        updated_at = now()
    WHERE id = v_wallet.id;

    INSERT INTO wallet_transactions (
        wallet_id,
        transaction_type,
        source,
        amount_paise,
        balance_after_paise,
        transaction_status,
        idempotency_key,
        description
    )
    VALUES (
        v_wallet.id,
        'credit',
        p_source,
        p_amount_paise,
        v_new_balance,
        'completed',
        p_idempotency_key,
        COALESCE(NULLIF(trim(p_description), ''), 'Wallet Add Money')
    )
    RETURNING id INTO v_tx_id;

    RETURN jsonb_build_object(
        'wallet_id', v_wallet.id,
        'transaction_id', v_tx_id,
        'balance_paise', v_new_balance,
        'amount_paise', p_amount_paise,
        'source', p_source,
        'already_credited', false
    );
END;
$$;
