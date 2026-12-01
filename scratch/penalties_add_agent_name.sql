-- ==============================================================================
-- Add the agent_name snapshot column (needed for the Google Sheet sync).
-- Run this in Supabase -> SQL Editor if you already created the tables before.
-- Safe to run more than once.
-- ==============================================================================
ALTER TABLE public.late_expense_penalties ADD COLUMN IF NOT EXISTS agent_name text;
ALTER TABLE public.manual_deductions      ADD COLUMN IF NOT EXISTS agent_name text;
