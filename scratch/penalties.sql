-- ==============================================================================
-- Shift Point Dashboard - Late Expenses Penalties (Deductions) System
-- Run this script in Supabase Dashboard -> SQL Editor
-- ==============================================================================

-- 1) Automatic late-expense penalties (one row per agent per missed expense day)
CREATE TABLE IF NOT EXISTS public.late_expense_penalties (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id        uuid NOT NULL REFERENCES public.profiles(id),
  agent_name      text,                          -- name snapshot (used by the Google Sheet sync)
  expense_date    date NOT NULL,                 -- the day whose expenses were not submitted
  cycle_start     date NOT NULL,                 -- start of the deduction cycle (the 6th of a month)
  penalty_number  integer NOT NULL,              -- 1st, 2nd, 3rd ... late in the cycle
  amount          numeric(12,2) NOT NULL,        -- original computed deduction (kept for audit)
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  cancelled_by    uuid REFERENCES public.profiles(id),
  cancelled_at    timestamptz,
  cancel_reason   text,
  email_sent_at   timestamptz,
  email_error     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- guarantees one penalty (and one email) per agent per day, even if the job runs twice
  CONSTRAINT late_expense_penalties_agent_date_key UNIQUE (agent_id, expense_date)
);

CREATE INDEX IF NOT EXISTS idx_late_penalties_cycle
  ON public.late_expense_penalties(cycle_start, agent_id);

-- 2) Manual deductions added by admins (independent from the automatic counter)
CREATE TABLE IF NOT EXISTS public.manual_deductions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id        uuid NOT NULL REFERENCES public.profiles(id),
  agent_name      text,                          -- name snapshot (used by the Google Sheet sync)
  amount          numeric(12,2) NOT NULL CHECK (amount > 0),
  reason          text NOT NULL,
  deduction_date  date NOT NULL,
  created_by      uuid NOT NULL REFERENCES public.profiles(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  cancelled_by    uuid REFERENCES public.profiles(id),
  cancelled_at    timestamptz,
  cancel_reason   text
);

CREATE INDEX IF NOT EXISTS idx_manual_deductions_date
  ON public.manual_deductions(deduction_date, agent_id);

-- 3) Lock the tables down: they are only accessed through the server (service role)
ALTER TABLE public.late_expense_penalties ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.manual_deductions ENABLE ROW LEVEL SECURITY;
