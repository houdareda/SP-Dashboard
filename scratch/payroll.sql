-- ==============================================================================
-- Shift Point Dashboard - Sales Payroll System
-- Run this script in Supabase Dashboard -> SQL Editor
-- ==============================================================================

-- 1) Global payroll settings (Google Sheet Web App URL & CC email)
CREATE TABLE IF NOT EXISTS public.payroll_settings (
  id         text PRIMARY KEY DEFAULT 'default',
  sheet_url  text,
  cc_email   text NOT NULL DEFAULT 'Markelgendy4@gmail.com',
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.payroll_settings (id, cc_email)
VALUES ('default', 'Markelgendy4@gmail.com')
ON CONFLICT (id) DO NOTHING;

-- 2) Recurring defaults per employee (carried over automatically to new months)
CREATE TABLE IF NOT EXISTS public.payroll_employee_defaults (
  agent_id          uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  agent_code        text,
  department        text NOT NULL DEFAULT 'Marketing',
  job_title         text NOT NULL DEFAULT 'Agent',
  basic_salary      numeric(12,2) NOT NULL DEFAULT 0,
  social_insurance  numeric(12,2) NOT NULL DEFAULT 0,
  medical_allowance numeric(12,2) NOT NULL DEFAULT 0,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- 3) Monthly payroll runs (linked to the 6th -> 5th deduction cycle)
CREATE TABLE IF NOT EXISTS public.payroll_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cycle_start date NOT NULL UNIQUE,   -- e.g. 2026-11-06
  cycle_end   date NOT NULL,          -- e.g. 2026-12-05
  label       text NOT NULL,          -- e.g. "December 2026"
  created_by  uuid REFERENCES public.profiles(id),
  locked_at   timestamptz,
  locked_by   uuid REFERENCES public.profiles(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- 4) Individual employee payroll rows inside a monthly run
CREATE TABLE IF NOT EXISTS public.payroll_entries (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id              uuid NOT NULL REFERENCES public.payroll_runs(id) ON DELETE CASCADE,
  agent_id            uuid NOT NULL REFERENCES public.profiles(id),
  agent_code          text,
  agent_name          text NOT NULL,
  agent_email         text,
  department          text NOT NULL DEFAULT 'Marketing',
  job_title           text NOT NULL DEFAULT 'Agent',

  -- Fixed & variable earnings
  basic               numeric(12,2) NOT NULL DEFAULT 0,
  bonus               numeric(12,2) NOT NULL DEFAULT 0,
  expenses            numeric(12,2) NOT NULL DEFAULT 0,
  team_management     numeric(12,2) NOT NULL DEFAULT 0,
  training            numeric(12,2) NOT NULL DEFAULT 0,

  -- Fixed deductions
  social_insurance    numeric(12,2) NOT NULL DEFAULT 0,
  medical_allowance   numeric(12,2) NOT NULL DEFAULT 0,

  -- Dynamic systems array: [{ system, leads, comm_monthly, comm_last_month }]
  systems_data        jsonb NOT NULL DEFAULT '[]'::jsonb,

  -- Deductions snapshot: [{ kind: 'auto'|'manual', label, amount, date, penalty_number? }]
  deductions_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,

  -- Cached totals
  gross_earnings      numeric(12,2) NOT NULL DEFAULT 0,
  total_deductions    numeric(12,2) NOT NULL DEFAULT 0,
  net_salary          numeric(12,2) NOT NULL DEFAULT 0,

  -- Email delivery tracking
  email_sent_at         timestamptz,
  email_error           text,
  sent_net_salary       numeric(12,2),
  sent_deductions_total numeric(12,2),

  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT payroll_entries_run_agent_key UNIQUE (run_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_payroll_entries_run
  ON public.payroll_entries(run_id);

-- 5) Lock tables down (accessed only through server actions via service role)
ALTER TABLE public.payroll_settings          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_employee_defaults ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_runs              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_entries           ENABLE ROW LEVEL SECURITY;
