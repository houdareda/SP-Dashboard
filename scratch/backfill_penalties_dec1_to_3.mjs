// Backfills late_expense_penalties for 2026-12-01, 2026-12-02, 2026-12-03
// Rules:
//  - Only active agents/senioragents (is_active = true) who submitted >= 1 expense in the last 30 days
//  - Late if no expense for that day OR expense created_at > 03:00 AM Cairo the next morning
//  - Idempotent via unique(agent_id, expense_date)
//  - Does NOT send old emails (only records in DB & triggers Google Sheet webhook)
import { createClient } from "@supabase/supabase-js";

const s = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function getPenaltyAmount(n) {
  if (n <= 1) return 0;
  if (n === 2) return 50;
  return 100;
}

const cycleStart = "2026-11-06";
const days = [
  { date: "2026-12-01", deadlineUtc: "2026-12-02T01:00:00Z", thirtyDaysAgo: "2026-11-01" },
  { date: "2026-12-02", deadlineUtc: "2026-12-03T01:00:00Z", thirtyDaysAgo: "2026-11-02" },
  { date: "2026-12-03", deadlineUtc: "2026-12-04T01:00:00Z", thirtyDaysAgo: "2026-11-03" },
];

const { data: agents, error: aErr } = await s
  .from("profiles")
  .select("id, full_name, role")
  .in("role", ["agent", "senioragent"])
  .eq("is_active", true)
  .order("full_name");

if (aErr) throw aErr;

const inserted = [];
for (const day of days) {
  const [{ data: exps }, { data: recent }] = await Promise.all([
    s.from("daily_expenses").select("agent_id, created_at").eq("expense_date", day.date),
    s.from("daily_expenses").select("agent_id").gte("expense_date", day.thirtyDaysAgo).lte("expense_date", day.date),
  ]);

  const expMap = new Map((exps || []).map((e) => [e.agent_id, e.created_at]));
  const recentSet = new Set((recent || []).map((r) => r.agent_id));
  const deadlineMs = new Date(day.deadlineUtc).getTime();

  for (const agent of agents || []) {
    if (!recentSet.has(agent.id)) continue; // inactive in last 30 days

    const createdAt = expMap.get(agent.id);
    const isLate = !createdAt || new Date(createdAt).getTime() > deadlineMs;
    if (!isLate) continue;

    const { count } = await s
      .from("late_expense_penalties")
      .select("id", { count: "exact", head: true })
      .eq("agent_id", agent.id)
      .eq("cycle_start", cycleStart);

    const penaltyNumber = (count || 0) + 1;
    const amount = getPenaltyAmount(penaltyNumber);

    const { error: insErr } = await s.from("late_expense_penalties").insert({
      agent_id: agent.id,
      agent_name: agent.full_name,
      expense_date: day.date,
      cycle_start: cycleStart,
      penalty_number: penaltyNumber,
      amount,
    });

    if (insErr) {
      if (insErr.code !== "23505") console.error("Insert error:", agent.full_name, day.date, insErr.message);
      continue;
    }

    inserted.push({
      date: day.date,
      agent: agent.full_name,
      penaltyNumber,
      amount,
      reason: createdAt ? "late_submit" : "missing",
    });
  }
}

console.log("=== BACKFILL COMPLETE ===");
console.log("Inserted rows:", inserted.length);
console.table(inserted);
