import { createClient } from "@supabase/supabase-js";
const s = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
for (const t of ["late_expense_penalties", "manual_deductions"]) {
  const { error, count } = await s.from(t).select("id", { count: "exact", head: true });
  console.log(t, error ? "MISSING/ERROR: " + error.message : "OK rows=" + count);
}
