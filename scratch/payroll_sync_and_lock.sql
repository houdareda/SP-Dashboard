-- ==============================================================================
-- Shift Point Dashboard - Payroll Cycle Lock & Post-Email Change Tracking
-- Run this script once in Supabase Dashboard -> SQL Editor.
-- Safe to run more than once (uses IF NOT EXISTS).
-- ==============================================================================

-- 1) Cycle locking (freeze finalized payroll runs as an immutable archive)
ALTER TABLE public.payroll_runs
  ADD COLUMN IF NOT EXISTS locked_at timestamptz,
  ADD COLUMN IF NOT EXISTS locked_by uuid REFERENCES public.profiles(id);

-- 2) Snapshot of emailed salary totals (detects any salary/deduction change after payslip email was sent)
ALTER TABLE public.payroll_entries
  ADD COLUMN IF NOT EXISTS sent_net_salary numeric(12,2),
  ADD COLUMN IF NOT EXISTS sent_deductions_total numeric(12,2);
