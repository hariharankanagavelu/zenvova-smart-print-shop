-- Apply after 002 in the same deployment. Only FastAPI may initiate credits.
-- Existing rows, read grants and policies are retained.
BEGIN;
ALTER TABLE public.wallet_topup_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wallet_topup_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.wallet_topup_sessions TO service_role;

ALTER TABLE public.student_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wallet_transactions ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.student_wallets, public.wallet_transactions
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.student_wallets, public.wallet_transactions TO service_role;

-- Include older RPC overloads which can bypass table policies.
DO $$
DECLARE fn regprocedure;
BEGIN
  FOR fn IN SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('wallet_credit_topup','wallet_credit_simulated','wallet_pay_order','wallet_get_or_create')
      AND p.prokind = 'f'
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END;
$$;
ALTER FUNCTION public.wallet_credit_topup(uuid,bigint,text,text,text)
  SET search_path = pg_catalog, public, pg_temp;
COMMIT;
