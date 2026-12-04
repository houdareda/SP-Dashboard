// Diagnostic script: checks Supabase tables, columns, and who missed expenses (2026-12-01 .. 2026-12-03)
// Read-only — does NOT modify any data or send any emails.
import { createClient } from "@supabase/supabase-js";

const s = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const checks = [
  {
    table: "late_expense_penalties",
    cols: "id,agent_id,agent_name,expense_date,cycle_start,penalty_number,amount,status,cancelled_by,cancelled_at,cancel_reason,email_sent_at,email_error,created_at",
  },
  {
    table: "manual_deductions",
    cols: "id,agent_id,agent_name,amount,reason,deduction_date,created_by,created_at,status,cancelled_by,cancelled_at,cancel_reason",
  },
  {
    table: "payroll_settings",
    cols: "id,sheet_url,cc_email,updated_at",
  },
  {
    table: "payroll_employee_defaults",
    cols: "agent_id,agent_code,department,job_title,basic_salary,social_insurance,medical_allowance",
  },
  {
    table: "payroll_runs",
    cols: "id,cycle_start,cycle_end,label",
  },
  {
    table: "payroll_entries",
    cols: "id,run_id,agent_id,systems_data,deductions_snapshot,net_salary,email_sent_at",
  },
];

console.log("=== 1) SUPABASE TABLES & COLUMNS CHECK ===");
for (const c of checks) {
  const { error, count } = await s.from(c.table).select(c.cols, { count: "exact", head: true });
  if (error) {
    console.log(`[FAIL] ${c.table}: ${error.message}`);
  } else {
    console.log(`[OK]   ${c.table} (rows: ${count})`);
  }
}

console.log("\n=== 2) ENV VARS CHECK (LOCAL .env.local) ===");
for (const k of ["CRON_SECRET", "SMTP_USER", "SMTP_PASS", "SMTP_FROM_NAME"]) {
  console.log(`${k}: ${process.env[k] ? "SET" : "MISSING"}`);
}

console.log("\n=== 3) MISSING EXPENSES CHECK (2026-12-01 to 2026-12-03) ===");
const { data: agents } = await s
  .from("profiles")
  .select("id, full_name, role")
  .in("role", ["agent", "senioragent"])
  .eq("is_active", true)
  .order("full_name");

const { data: pendingReqs } = await s
  .from("edit_expense_requests")
  .select("agent_id, requested_changes")
  .eq("status", "pending");

for (const d of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
  const { data: exps } = await s.from("daily_expenses").select("agent_id").eq("expense_date", d);
  const covered = new Set((exps || []).map((e) => e.agent_id));
  (pendingReqs || []).forEach((r) => {
    if (r.requested_changes?.expense_date === d) covered.add(r.agent_id);
  });
  const missing = (agents || []).filter((a) => !covered.has(a.id));
  console.log(`Date ${d}: ${missing.length} missing -> ${missing.map((a) => a.full_name).join(", ") || "None"}`);
}
