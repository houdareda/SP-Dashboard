import { supabaseAdmin, fetchAllRows } from "@/lib/supabaseAdmin";
import { sendLateExpenseEmail } from "@/lib/email";
import { syncAgentsDeductionsToPayroll } from "@/lib/payrollSync";
import {
  PENALTY_START_DATE,
  PENALTY_DEADLINE_HOUR,
  addDays,
  getCairoNow,
  getCycleStart,
  getPenaltyAmount,
} from "@/lib/penaltyUtils";

export interface LateCheckResult {
  skipped?: string;
  targetDate?: string;
  checkedAgents?: number;
  newPenalties?: number;
  emailsSent?: number;
  emailsFailed?: number;
  cleanedNotifications?: number;
}

/**
 * Nightly job: after 03:00 Cairo time, every active agent / senior agent that did not submit
 * (or request) expenses for the previous day gets a penalty row + ONE warning email.
 *
 * Idempotent: the (agent_id, expense_date) unique constraint guarantees one penalty per day,
 * and the email is "claimed" atomically so a re-run never sends a second email.
 */
export async function runLateExpenseCheck(now: Date = new Date()): Promise<LateCheckResult> {
  const { dateStr: todayStr, hour } = getCairoNow(now);

  if (hour < PENALTY_DEADLINE_HOUR) {
    return { skipped: `before ${PENALTY_DEADLINE_HOUR}:00 Cairo time` };
  }

  const targetDate = addDays(todayStr, -1);
  if (targetDate < PENALTY_START_DATE) {
    return { skipped: `expense day ${targetDate} is before system start (${PENALTY_START_DATE})`, targetDate };
  }

  // 1. Active agents / senior agents
  const { data: agents, error: agentsError } = await supabaseAdmin
    .from("profiles")
    .select("id, full_name, role")
    .in("role", ["agent", "senioragent"])
    .eq("is_active", true);

  if (agentsError) throw new Error(`Failed to load agents: ${agentsError.message}`);

  // 2. Who already covered the target day (submitted report, or a pending past-date request)
  //    AND who has been active in the last 30 days (at least 1 expense in the past 30 days)
  const thirtyDaysAgo = addDays(targetDate, -30);
  const [
    { data: reports, error: reportsError },
    { data: pendingReqs, error: pendingError },
    recentActivity,
  ] = await Promise.all([
    supabaseAdmin.from("daily_expenses").select("agent_id").eq("expense_date", targetDate),
    supabaseAdmin
      .from("edit_expense_requests")
      .select("agent_id, requested_changes")
      .eq("status", "pending"),
    fetchAllRows<{ agent_id: string }>("daily_expenses", "agent_id", (q) =>
      q.gte("expense_date", thirtyDaysAgo).lte("expense_date", targetDate)
    ),
  ]);

  if (reportsError) throw new Error(`Failed to load expenses: ${reportsError.message}`);
  if (pendingError) throw new Error(`Failed to load pending requests: ${pendingError.message}`);

  const recentlyActive = new Set<string>((recentActivity || []).map((r: any) => r.agent_id));
  const covered = new Set<string>((reports || []).map((r: any) => r.agent_id));
  (pendingReqs || []).forEach((r: any) => {
    if (r.requested_changes?.expense_date === targetDate) covered.add(r.agent_id);
  });

  // Skip agents with zero expenses in the last 30 days (treated as inactive)
  const lateAgents = (agents || []).filter(
    (a: any) => recentlyActive.has(a.id) && !covered.has(a.id)
  );
  const cycleStart = getCycleStart(targetDate);

  // 3. Create penalty rows (idempotent)
  let newPenalties = 0;
  const penalizedAgentIds: string[] = [];
  for (const agent of lateAgents) {
    const { count, error: countError } = await supabaseAdmin
      .from("late_expense_penalties")
      .select("id", { count: "exact", head: true })
      .eq("agent_id", agent.id)
      .eq("cycle_start", cycleStart);

    if (countError) {
      console.error("late check: count error", agent.id, countError);
      continue;
    }

    const penaltyNumber = (count || 0) + 1;
    const { error: insertError } = await supabaseAdmin.from("late_expense_penalties").insert({
      agent_id: agent.id,
      agent_name: agent.full_name,
      expense_date: targetDate,
      cycle_start: cycleStart,
      penalty_number: penaltyNumber,
      amount: getPenaltyAmount(penaltyNumber),
    });

    if (insertError) {
      // 23505 = unique violation → already processed for this day
      if (insertError.code !== "23505") {
        console.error("late check: insert error", agent.id, insertError);
      }
      continue;
    }
    newPenalties++;
    penalizedAgentIds.push(agent.id);
  }

  // Immediately push new penalties into payroll_entries if an unlocked payroll run exists for this cycle
  if (penalizedAgentIds.length > 0) {
    await syncAgentsDeductionsToPayroll(penalizedAgentIds, cycleStart);
  }

  // 4. Send (or retry) the one email per agent for the target day
  const { data: unsent } = await supabaseAdmin
    .from("late_expense_penalties")
    .select("id, agent_id, expense_date, penalty_number, amount")
    .eq("expense_date", targetDate)
    .is("email_sent_at", null);

  const namesById = new Map<string, string>((agents || []).map((a: any) => [a.id, a.full_name]));
  let emailsSent = 0;
  let emailsFailed = 0;

  for (const row of unsent || []) {
    // Atomic claim: only one concurrent run can flip email_sent_at from null
    const { data: claimed } = await supabaseAdmin
      .from("late_expense_penalties")
      .update({ email_sent_at: new Date().toISOString(), email_error: null })
      .eq("id", row.id)
      .is("email_sent_at", null)
      .select("id");

    if (!claimed || claimed.length === 0) continue;

    try {
      const { data: userData, error: userError } = await supabaseAdmin.auth.admin.getUserById(row.agent_id);
      const email = userData?.user?.email;
      if (userError || !email) throw new Error(userError?.message || "Agent has no email address.");

      await sendLateExpenseEmail({
        to: email,
        agentName: namesById.get(row.agent_id) || "موظف",
        expenseDate: row.expense_date,
        penaltyNumber: row.penalty_number,
        amount: Number(row.amount) || 0,
      });
      emailsSent++;
    } catch (err: any) {
      emailsFailed++;
      console.error("late check: email failed", row.agent_id, err);
      // release the claim so the next run retries
      await supabaseAdmin
        .from("late_expense_penalties")
        .update({ email_sent_at: null, email_error: String(err?.message || err).slice(0, 500) })
        .eq("id", row.id);
    }
  }

  // 5. Auto-clean read notifications older than 30 days so the notifications table stays lean
  let cleanedNotifications = 0;
  try {
    const cutoffIso = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { count: deletedCount, error: cleanErr } = await supabaseAdmin
      .from("notifications")
      .delete({ count: "exact" })
      .eq("is_read", true)
      .lt("created_at", cutoffIso);

    if (cleanErr) {
      console.error("late check: notifications cleanup error", cleanErr.message);
    } else {
      cleanedNotifications = deletedCount || 0;
    }
  } catch (cleanEx) {
    console.error("late check: notifications cleanup exception", cleanEx);
  }

  return {
    targetDate,
    checkedAgents: (agents || []).length,
    newPenalties,
    emailsSent,
    emailsFailed,
    cleanedNotifications,
  };
}
