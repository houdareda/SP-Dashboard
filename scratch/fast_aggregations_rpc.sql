-- ==============================================================================
-- Shift Point Dashboard - High-Speed Server-Side Aggregations (RPC)
-- Eliminates downloading thousands of rows over the network and removes any
-- 1,000-row PostgREST truncation when computing custody balances & fund summaries.
--
-- Run once in: Supabase Dashboard -> SQL Editor -> New Query -> Run
-- ==============================================================================

-- 1. Supporting composite indexes for fast status + date/timestamp filtering
CREATE INDEX IF NOT EXISTS idx_fund_requests_status_request_date
  ON public.fund_requests(status, request_date DESC);

CREATE INDEX IF NOT EXISTS idx_fund_requests_status_approved_at
  ON public.fund_requests(status, approved_at DESC);

-- 2. RPC: Instant single-agent custody balance calculation inside Postgres
-- Formula: (Approved Funds + Received Transfers) - (Personal & Marketing Expenses + Sent Transfers)
CREATE OR REPLACE FUNCTION public.get_agent_custody_balance(p_agent_id uuid)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_approved_funds numeric := 0;
  v_expenses_spent numeric := 0;
  v_transfers_sent numeric := 0;
  v_transfers_received numeric := 0;
BEGIN
  IF p_agent_id IS NULL THEN
    RETURN 0;
  END IF;

  -- A) All-time approved fund requests
  SELECT COALESCE(SUM(COALESCE(fr.amount_approved, 0)), 0)
  INTO v_approved_funds
  FROM public.fund_requests fr
  WHERE fr.agent_id = p_agent_id
    AND fr.status = 'approved';

  -- B) All-time pure expenses (personal + dynamic marketing_expenses JSONB or legacy columns)
  SELECT COALESCE(
    SUM(
      COALESCE(de.personal_expense, 0) +
      CASE
        WHEN de.marketing_expenses IS NOT NULL
             AND jsonb_typeof(de.marketing_expenses) = 'object'
             AND de.marketing_expenses <> '{}'::jsonb
        THEN COALESCE(
          (
            SELECT SUM(
              CASE
                WHEN jsonb_typeof(kv.value) = 'number' THEN (kv.value #>> '{}')::numeric
                WHEN jsonb_typeof(kv.value) = 'string'
                     AND (kv.value #>> '{}') ~ '^-?[0-9]+(\.[0-9]+)?$'
                THEN (kv.value #>> '{}')::numeric
                ELSE 0
              END
            )
            FROM jsonb_each(de.marketing_expenses) AS kv
          ),
          0
        )
        ELSE COALESCE(de.marketing_1, 0) + COALESCE(de.marketing_2, 0) + COALESCE(de.marketing_3, 0)
      END
    ),
    0
  )
  INTO v_expenses_spent
  FROM public.daily_expenses de
  WHERE de.agent_id = p_agent_id;

  -- C) All-time custody transfers sent (uses idx_expense_transfers_from_agent)
  SELECT COALESCE(SUM(COALESCE(et.amount, 0)), 0)
  INTO v_transfers_sent
  FROM public.expense_transfers et
  WHERE et.from_agent_id = p_agent_id;

  -- D) All-time custody transfers received (uses idx_expense_transfers_to_agent)
  SELECT COALESCE(SUM(COALESCE(et.amount, 0)), 0)
  INTO v_transfers_received
  FROM public.expense_transfers et
  WHERE et.to_agent_id = p_agent_id;

  RETURN (v_approved_funds + v_transfers_received) - (v_expenses_spent + v_transfers_sent);
END;
$$;

-- 3. RPC: Instant fund requests summary & per-agent breakdown for Management History
-- Supports all date, action-timestamp, agent, and multi-wallet phone filters inside Postgres.
CREATE OR REPLACE FUNCTION public.get_fund_requests_summary(
  p_start_date date DEFAULT NULL,
  p_end_date date DEFAULT NULL,
  p_action_start_utc timestamptz DEFAULT NULL,
  p_action_end_utc timestamptz DEFAULT NULL,
  p_agent_ids uuid[] DEFAULT NULL,
  p_wallet_phones text[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result jsonb;
BEGIN
  WITH base_requests AS (
    SELECT
      fr.id,
      fr.agent_id,
      COALESCE(fr.amount_approved, 0)::numeric AS amount_approved,
      COALESCE(fr.is_multi_wallet, false) AS is_multi_wallet,
      fr.multi_wallet_data,
      w.phone_number AS primary_phone
    FROM public.fund_requests fr
    LEFT JOIN public.wallets w ON w.id = fr.wallet_id
    WHERE fr.status = 'approved'
      AND (p_start_date IS NULL OR fr.request_date >= p_start_date)
      AND (p_end_date IS NULL OR fr.request_date <= p_end_date)
      AND (p_action_start_utc IS NULL OR fr.approved_at >= p_action_start_utc)
      AND (p_action_end_utc IS NULL OR fr.approved_at <= p_action_end_utc)
      AND (p_agent_ids IS NULL OR cardinality(p_agent_ids) = 0 OR fr.agent_id = ANY(p_agent_ids))
  ),
  matched_requests AS (
    SELECT
      br.id,
      br.agent_id,
      CASE
        WHEN p_wallet_phones IS NULL OR cardinality(p_wallet_phones) = 0 THEN
          br.amount_approved
        WHEN br.is_multi_wallet
             AND br.multi_wallet_data IS NOT NULL
             AND jsonb_typeof(br.multi_wallet_data) = 'array'
        THEN COALESCE(
          (
            SELECT SUM(
              CASE
                WHEN jsonb_typeof(elem -> 'amount_approved') = 'number'
                THEN (elem ->> 'amount_approved')::numeric
                WHEN (elem ->> 'amount_approved') ~ '^-?[0-9]+(\.[0-9]+)?$'
                THEN (elem ->> 'amount_approved')::numeric
                ELSE 0
              END
            )
            FROM jsonb_array_elements(br.multi_wallet_data) AS elem
            WHERE jsonb_typeof(elem) = 'object'
              AND COALESCE((elem ->> '__audit')::boolean, false) = false
              AND (elem ->> 'phone_number') = ANY(p_wallet_phones)
          ),
          0
        )
        ELSE
          br.amount_approved
      END AS effective_amount
    FROM base_requests br
    WHERE (
      p_wallet_phones IS NULL
      OR cardinality(p_wallet_phones) = 0
      OR (
        CASE
          WHEN br.is_multi_wallet
               AND br.multi_wallet_data IS NOT NULL
               AND jsonb_typeof(br.multi_wallet_data) = 'array'
          THEN EXISTS (
            SELECT 1
            FROM jsonb_array_elements(br.multi_wallet_data) AS elem
            WHERE jsonb_typeof(elem) = 'object'
              AND COALESCE((elem ->> '__audit')::boolean, false) = false
              AND (elem ->> 'phone_number') = ANY(p_wallet_phones)
          )
          ELSE
            br.primary_phone = ANY(p_wallet_phones)
        END
      )
    )
  ),
  per_agent AS (
    SELECT
      mr.agent_id,
      COALESCE(p.full_name, 'موظف') AS agent_name,
      SUM(mr.effective_amount) AS total_amount,
      COUNT(*)::int AS req_count
    FROM matched_requests mr
    LEFT JOIN public.profiles p ON p.id = mr.agent_id
    GROUP BY mr.agent_id, p.full_name
  )
  SELECT jsonb_build_object(
    'totalTransferred', COALESCE((SELECT SUM(total_amount) FROM per_agent), 0),
    'approvedCount', COALESCE((SELECT SUM(req_count) FROM per_agent), 0),
    'recipients', COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'agentId', pa.agent_id,
            'agentName', pa.agent_name,
            'totalAmount', pa.total_amount,
            'count', pa.req_count
          )
          ORDER BY pa.total_amount DESC
        )
        FROM per_agent pa
      ),
      '[]'::jsonb
    )
  )
  INTO v_result;

  RETURN v_result;
END;
$$;

-- 4. Least-privilege security: restrict execution strictly to server-side `service_role`
REVOKE ALL ON FUNCTION public.get_agent_custody_balance(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_agent_custody_balance(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.get_fund_requests_summary(date, date, timestamptz, timestamptz, uuid[], text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_fund_requests_summary(date, date, timestamptz, timestamptz, uuid[], text[]) TO service_role;
