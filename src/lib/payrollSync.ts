import { supabaseAdmin, fetchAllRows } from "@/lib/supabaseAdmin";
import { getCycleEnd } from "@/lib/penaltyUtils";
import {
  calculatePayrollTotals,
  round1,
  type PayrollDeductionItem,
  type PayrollEntryRecord,
  type PayrollSystemEntry,
} from "@/lib/payrollUtils";

/** Fetches all auth users' emails keyed by user id (handles pagination beyond 1000 users). */
export async function getAuthEmailsMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  let page = 1;
  const perPage = 1000;

  while (true) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage });
    if (error) {
      console.error("getAuthEmailsMap error:", error.message);
      break;
    }
    const users = data?.users || [];
    for (const u of users) {
      if (u.id && u.email) {
        map.set(u.id, u.email.replace(/\s+/g, "").trim());
      }
    }
    if (users.length < perPage) break;
    page++;
  }

  return map;
}

/** Normalizes a raw DB payroll_entries row into PayrollEntryRecord. */
export function normalizePayrollEntry(
  row: any,
  extras?: { is_active?: boolean; deductions_changed_after_email?: boolean }
): PayrollEntryRecord {
  const systems: PayrollSystemEntry[] = Array.isArray(row.systems_data)
    ? row.systems_data.map((s: any) => ({
        system: Number(s.system),
        leads: round1(Number(s.leads) || 0),
        comm_monthly: round1(Number(s.comm_monthly) || 0),
        comm_last_month: round1(Number(s.comm_last_month) || 0),
      }))
    : [];

  return {
    id: row.id,
    run_id: row.run_id,
    agent_id: row.agent_id,
    agent_code: row.agent_code || null,
    agent_name: row.agent_name,
    agent_email: row.agent_email || null,
    is_active: extras?.is_active ?? row.is_active ?? true,
    department: row.department || "Marketing",
    job_title: row.job_title || "Agent",
    basic: round1(Number(row.basic) || 0),
    bonus: round1(Number(row.bonus) || 0),
    expenses: round1(Number(row.expenses) || 0),
    team_management: round1(Number(row.team_management) || 0),
    training: round1(Number(row.training) || 0),
    social_insurance: round1(Number(row.social_insurance) || 0),
    medical_allowance: round1(Number(row.medical_allowance) || 0),
    systems_data: systems,
    deductions_snapshot: Array.isArray(row.deductions_snapshot) ? row.deductions_snapshot : [],
    gross_earnings: round1(Number(row.gross_earnings) || 0),
    total_deductions: round1(Number(row.total_deductions) || 0),
    net_salary: round1(Number(row.net_salary) || 0),
    email_sent_at: row.email_sent_at || null,
    email_error: row.email_error || null,
    sent_net_salary:
      row.sent_net_salary !== undefined && row.sent_net_salary !== null
        ? round1(Number(row.sent_net_salary))
        : null,
    sent_deductions_total:
      row.sent_deductions_total !== undefined && row.sent_deductions_total !== null
        ? round1(Number(row.sent_deductions_total))
        : null,
    deductions_changed_after_email:
      extras?.deductions_changed_after_email ?? Boolean(row.deductions_changed_after_email),
  };
}

/** Checks whether the payroll run for `cycleStart` exists and is locked/finalized. */
export async function getCycleLockInfo(
  cycleStart: string
): Promise<{ locked: boolean; runId: string | null; lockedAt: string | null }> {
  const { data: run } = await supabaseAdmin
    .from("payroll_runs")
    .select("*")
    .eq("cycle_start", cycleStart)
    .maybeSingle();

  if (!run) return { locked: false, runId: null, lockedAt: null };
  return {
    locked: Boolean(run.locked_at),
    runId: run.id,
    lockedAt: run.locked_at || null,
  };
}

/** Compares two deduction snapshot arrays canonically. */
export function snapshotsEqual(a: PayrollDeductionItem[], b: PayrollDeductionItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.kind !== y.kind ||
      x.label !== y.label ||
      round1(Number(x.amount) || 0) !== round1(Number(y.amount) || 0) ||
      x.date !== y.date ||
      (x.penalty_number ?? null) !== (y.penalty_number ?? null)
    ) {
      return false;
    }
  }
  return true;
}

/** Tracks the maximum ISO timestamp seen per agent across created_at / cancelled_at. */
function bumpLatestTimestamp(map: Map<string, string>, agentId: string, iso?: string | null) {
  if (!iso) return;
  const prev = map.get(agentId);
  if (!prev || new Date(iso).getTime() > new Date(prev).getTime()) {
    map.set(agentId, iso);
  }
}

/**
 * Fetches live deductions for a full cycle (using fetchAllRows to avoid Supabase's 1000-row cap).
 * - `activeByAgent`: active late penalties + active manual deductions for payroll calculation.
 * - `latestChangeByAgent`: latest created_at / cancelled_at across ALL rows (active & cancelled),
 *   used to detect if anything changed after a payslip email was already sent.
 */
export async function buildLiveDeductionsMap(
  cycleStart: string,
  cycleEnd: string
): Promise<{
  activeByAgent: Map<string, PayrollDeductionItem[]>;
  latestChangeByAgent: Map<string, string>;
}> {
  const [penalties, manual] = await Promise.all([
    fetchAllRows<any>(
      "late_expense_penalties",
      "agent_id, expense_date, penalty_number, amount, status, created_at, cancelled_at",
      (q) => q.eq("cycle_start", cycleStart).order("penalty_number", { ascending: true })
    ),
    fetchAllRows<any>(
      "manual_deductions",
      "agent_id, deduction_date, reason, amount, status, created_at, cancelled_at",
      (q) =>
        q
          .gte("deduction_date", cycleStart)
          .lte("deduction_date", cycleEnd)
          .order("deduction_date", { ascending: true })
          .order("created_at", { ascending: true })
    ),
  ]);

  const activeByAgent = new Map<string, PayrollDeductionItem[]>();
  const latestChangeByAgent = new Map<string, string>();

  const push = (agentId: string, item: PayrollDeductionItem) => {
    const arr = activeByAgent.get(agentId) || [];
    arr.push(item);
    activeByAgent.set(agentId, arr);
  };

  // Ensure deterministic ordering even across chunked fetches
  penalties.sort((a, b) => {
    if (a.penalty_number !== b.penalty_number) return a.penalty_number - b.penalty_number;
    return String(a.expense_date || "").localeCompare(String(b.expense_date || ""));
  });

  manual.sort((a, b) => {
    const dateCmp = String(a.deduction_date || "").localeCompare(String(b.deduction_date || ""));
    if (dateCmp !== 0) return dateCmp;
    return String(a.created_at || "").localeCompare(String(b.created_at || ""));
  });

  for (const p of penalties) {
    bumpLatestTimestamp(latestChangeByAgent, p.agent_id, p.created_at);
    bumpLatestTimestamp(latestChangeByAgent, p.agent_id, p.cancelled_at);
    if (p.status === "active") {
      push(p.agent_id, {
        kind: "auto",
        label: `تأخير #${p.penalty_number} (${p.expense_date})`,
        amount: round1(Number(p.amount) || 0),
        date: p.expense_date,
        penalty_number: p.penalty_number,
      });
    }
  }

  for (const m of manual) {
    bumpLatestTimestamp(latestChangeByAgent, m.agent_id, m.created_at);
    bumpLatestTimestamp(latestChangeByAgent, m.agent_id, m.cancelled_at);
    if (m.status === "active") {
      push(m.agent_id, {
        kind: "manual",
        label: m.reason,
        amount: round1(Number(m.amount) || 0),
        date: m.deduction_date,
      });
    }
  }

  return { activeByAgent, latestChangeByAgent };
}

/** Fast single-agent version of live deductions lookup. */
export async function buildLiveDeductionsForAgent(
  agentId: string,
  cycleStart: string,
  cycleEnd: string
): Promise<{ items: PayrollDeductionItem[]; latestChangeAt: string | null }> {
  const [penaltiesRes, manualRes] = await Promise.all([
    supabaseAdmin
      .from("late_expense_penalties")
      .select("expense_date, penalty_number, amount, status, created_at, cancelled_at")
      .eq("agent_id", agentId)
      .eq("cycle_start", cycleStart)
      .order("penalty_number", { ascending: true }),
    supabaseAdmin
      .from("manual_deductions")
      .select("deduction_date, reason, amount, status, created_at, cancelled_at")
      .eq("agent_id", agentId)
      .gte("deduction_date", cycleStart)
      .lte("deduction_date", cycleEnd)
      .order("deduction_date", { ascending: true })
      .order("created_at", { ascending: true }),
  ]);

  if (penaltiesRes.error) throw new Error(penaltiesRes.error.message);
  if (manualRes.error) throw new Error(manualRes.error.message);

  const items: PayrollDeductionItem[] = [];
  let latestChangeAt: string | null = null;
  const bump = (iso?: string | null) => {
    if (!iso) return;
    if (!latestChangeAt || new Date(iso).getTime() > new Date(latestChangeAt).getTime()) {
      latestChangeAt = iso;
    }
  };

  for (const p of penaltiesRes.data || []) {
    bump(p.created_at);
    bump(p.cancelled_at);
    if (p.status === "active") {
      items.push({
        kind: "auto",
        label: `تأخير #${p.penalty_number} (${p.expense_date})`,
        amount: round1(Number(p.amount) || 0),
        date: p.expense_date,
        penalty_number: p.penalty_number,
      });
    }
  }

  for (const m of manualRes.data || []) {
    bump(m.created_at);
    bump(m.cancelled_at);
    if (m.status === "active") {
      items.push({
        kind: "manual",
        label: m.reason,
        amount: round1(Number(m.amount) || 0),
        date: m.deduction_date,
      });
    }
  }

  return { items, latestChangeAt };
}

/** Determines if an employee's salary/deductions changed after their payslip email was sent. */
export function computeChangedAfterEmail(
  row: {
    email_sent_at?: string | null;
    sent_net_salary?: number | null;
    sent_deductions_total?: number | null;
  },
  latestDeductionChangeAt: string | null | undefined,
  currentNetSalary: number,
  currentTotalDeductions: number
): boolean {
  if (!row.email_sent_at) return false;

  if (row.sent_net_salary !== undefined && row.sent_net_salary !== null) {
    if (round1(Number(row.sent_net_salary)) !== round1(currentNetSalary)) return true;
  }
  if (row.sent_deductions_total !== undefined && row.sent_deductions_total !== null) {
    if (round1(Number(row.sent_deductions_total)) !== round1(currentTotalDeductions)) return true;
  }

  if (latestDeductionChangeAt) {
    if (new Date(latestDeductionChangeAt).getTime() > new Date(row.email_sent_at).getTime()) {
      return true;
    }
  }
  return false;
}

/** Executes DB updates in safe sequential batches with explicit error checking. */
export async function runBatchedPayrollUpdates(
  updates: { id: string; payload: Record<string, any> }[],
  batchSize: number = 10
): Promise<{ failedCount: number; firstError: string | null }> {
  let failedCount = 0;
  let firstError: string | null = null;

  for (let i = 0; i < updates.length; i += batchSize) {
    const chunk = updates.slice(i, i + batchSize);
    const results = await Promise.all(
      chunk.map((u) => supabaseAdmin.from("payroll_entries").update(u.payload).eq("id", u.id))
    );
    for (const r of results) {
      if (r.error) {
        failedCount++;
        if (!firstError) firstError = r.error.message;
        console.error("payroll_entries update error:", r.error.message);
      }
    }
  }

  return { failedCount, firstError };
}

/**
 * Synchronizes an entire unlocked payroll run with live deductions from
 * `late_expense_penalties` and `manual_deductions`.
 * - Preserves all manual edits (`basic`, `bonus`, `systems_data`, etc.).
 * - Updates BOTH active and inactive agents already present in the run.
 * - Auto-adds any agent who has active deductions in this cycle and was missing from the run.
 * - Never touches a locked (`locked_at != null`) run.
 */
export async function syncPayrollRunWithLiveDeductions(
  run: { id: string; cycle_start: string; cycle_end: string; locked_at?: string | null },
  existingRows: any[],
  options?: { syncEmployees?: boolean }
): Promise<{
  rows: any[];
  changedIds: string[];
  addedIds: string[];
  latestChangeByAgent: Map<string, string>;
}> {
  if (run.locked_at) {
    return {
      rows: existingRows,
      changedIds: [],
      addedIds: [],
      latestChangeByAgent: new Map(),
    };
  }

  const syncEmployees = options?.syncEmployees ?? false;
  const { activeByAgent, latestChangeByAgent } = await buildLiveDeductionsMap(
    run.cycle_start,
    run.cycle_end
  );

  const existingAgentIds = new Set<string>(existingRows.map((r) => r.agent_id));
  const addedRows: any[] = [];
  let activeProfilesById = new Map<string, { id: string; full_name: string; role: string }>();
  let authEmailsMap: Map<string, string> | null = null;

  if (syncEmployees) {
    // Full employee sync: auto-add any active agent missing from the run & keep names/emails fresh
    const [profilesRes, emailsMap] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select("id, full_name, role")
        .in("role", ["agent", "senioragent"])
        .eq("is_active", true)
        .order("full_name"),
      getAuthEmailsMap(),
    ]);

    if (profilesRes.error) throw new Error(profilesRes.error.message);
    authEmailsMap = emailsMap;

    const activeProfiles = profilesRes.data || [];
    activeProfilesById = new Map(activeProfiles.map((p: any) => [p.id, p]));

    const missingAgents = activeProfiles.filter((a: any) => !existingAgentIds.has(a.id));
    if (missingAgents.length > 0) {
      const { data: defaultsData } = await supabaseAdmin
        .from("payroll_employee_defaults")
        .select("*")
        .in(
          "agent_id",
          missingAgents.map((a: any) => a.id)
        );

      const defaultsByAgent = new Map<string, any>(
        (defaultsData || []).map((d: any) => [d.agent_id, d])
      );

      const toInsert = missingAgents.map((agent: any) => {
        const def = defaultsByAgent.get(agent.id);
        const deductions = activeByAgent.get(agent.id) || [];
        const basic = Number(def?.basic_salary) || 0;
        const social = Number(def?.social_insurance) || 0;
        const medical = Number(def?.medical_allowance) || 0;
        const totals = calculatePayrollTotals({
          basic,
          bonus: 0,
          expenses: 0,
          team_management: 0,
          training: 0,
          social_insurance: social,
          medical_allowance: medical,
          systems_data: [],
          deductions_snapshot: deductions,
        });

        return {
          run_id: run.id,
          agent_id: agent.id,
          agent_code: def?.agent_code || null,
          agent_name: agent.full_name,
          agent_email: emailsMap.get(agent.id) || null,
          department: def?.department || "Marketing",
          job_title: def?.job_title || (agent.role === "senioragent" ? "Senior Agent" : "Agent"),
          basic,
          bonus: 0,
          expenses: 0,
          team_management: 0,
          training: 0,
          social_insurance: social,
          medical_allowance: medical,
          systems_data: [],
          deductions_snapshot: deductions,
          gross_earnings: totals.grossEarnings,
          total_deductions: totals.totalDeductions,
          net_salary: totals.netSalary,
        };
      });

      const { data: inserted, error: insErr } = await supabaseAdmin
        .from("payroll_entries")
        .upsert(toInsert, { onConflict: "run_id,agent_id", ignoreDuplicates: true })
        .select("*");

      if (insErr) {
        console.error("syncPayrollRunWithLiveDeductions insert error:", insErr.message);
      } else if (inserted) {
        addedRows.push(...inserted);
      }
    }
  } else {
    // Lightweight mode (background poll): only auto-add newly deducted active agents missing from run
    const missingDeductedAgentIds = Array.from(activeByAgent.keys()).filter(
      (aid) => !existingAgentIds.has(aid)
    );

    if (missingDeductedAgentIds.length > 0) {
      const [profilesRes, defaultsRes, emailsMap] = await Promise.all([
        supabaseAdmin
          .from("profiles")
          .select("id, full_name, role, is_active")
          .in("id", missingDeductedAgentIds)
          .in("role", ["agent", "senioragent"])
          .eq("is_active", true),
        supabaseAdmin
          .from("payroll_employee_defaults")
          .select("*")
          .in("agent_id", missingDeductedAgentIds),
        getAuthEmailsMap(),
      ]);

      const defaultsByAgent = new Map<string, any>(
        (defaultsRes.data || []).map((d: any) => [d.agent_id, d])
      );

      const toInsert: any[] = [];
      for (const agent of profilesRes.data || []) {
        const def = defaultsByAgent.get(agent.id);
        const deductions = activeByAgent.get(agent.id) || [];
        const basic = Number(def?.basic_salary) || 0;
        const social = Number(def?.social_insurance) || 0;
        const medical = Number(def?.medical_allowance) || 0;
        const totals = calculatePayrollTotals({
          basic,
          bonus: 0,
          expenses: 0,
          team_management: 0,
          training: 0,
          social_insurance: social,
          medical_allowance: medical,
          systems_data: [],
          deductions_snapshot: deductions,
        });

        toInsert.push({
          run_id: run.id,
          agent_id: agent.id,
          agent_code: def?.agent_code || null,
          agent_name: agent.full_name,
          agent_email: emailsMap.get(agent.id) || null,
          department: def?.department || "Marketing",
          job_title: def?.job_title || (agent.role === "senioragent" ? "Senior Agent" : "Agent"),
          basic,
          bonus: 0,
          expenses: 0,
          team_management: 0,
          training: 0,
          social_insurance: social,
          medical_allowance: medical,
          systems_data: [],
          deductions_snapshot: deductions,
          gross_earnings: totals.grossEarnings,
          total_deductions: totals.totalDeductions,
          net_salary: totals.netSalary,
        });
      }

      if (toInsert.length > 0) {
        const { data: inserted, error: insErr } = await supabaseAdmin
          .from("payroll_entries")
          .upsert(toInsert, { onConflict: "run_id,agent_id", ignoreDuplicates: true })
          .select("*");

        if (insErr) {
          console.error("syncPayrollRunWithLiveDeductions insert error:", insErr.message);
        } else if (inserted) {
          addedRows.push(...inserted);
        }
      }
    }
  }

  const now = new Date().toISOString();
  const updates: { id: string; payload: Record<string, any> }[] = [];
  const changedIds: string[] = [];

  const updatedExisting = existingRows.map((row) => {
    const freshDeductions = activeByAgent.get(row.agent_id) || [];
    const currentSnapshot: PayrollDeductionItem[] = Array.isArray(row.deductions_snapshot)
      ? row.deductions_snapshot
      : [];

    const totals = calculatePayrollTotals({
      basic: Number(row.basic) || 0,
      bonus: Number(row.bonus) || 0,
      expenses: Number(row.expenses) || 0,
      team_management: Number(row.team_management) || 0,
      training: Number(row.training) || 0,
      social_insurance: Number(row.social_insurance) || 0,
      medical_allowance: Number(row.medical_allowance) || 0,
      systems_data: Array.isArray(row.systems_data) ? row.systems_data : [],
      deductions_snapshot: freshDeductions,
    });

    const latestProf = syncEmployees ? activeProfilesById.get(row.agent_id) : undefined;
    const nextName = latestProf?.full_name || row.agent_name;
    const nextEmail =
      (syncEmployees && authEmailsMap?.get(row.agent_id)) || row.agent_email || null;

    const needsDbWrite =
      !snapshotsEqual(currentSnapshot, freshDeductions) ||
      round1(Number(row.gross_earnings) || 0) !== totals.grossEarnings ||
      round1(Number(row.total_deductions) || 0) !== totals.totalDeductions ||
      round1(Number(row.net_salary) || 0) !== totals.netSalary ||
      nextName !== row.agent_name ||
      nextEmail !== (row.agent_email || null);

    if (needsDbWrite) {
      changedIds.push(row.id);
      updates.push({
        id: row.id,
        payload: {
          agent_name: nextName,
          agent_email: nextEmail,
          deductions_snapshot: freshDeductions,
          gross_earnings: totals.grossEarnings,
          total_deductions: totals.totalDeductions,
          net_salary: totals.netSalary,
          updated_at: now,
        },
      });
    }

    return {
      ...row,
      agent_name: nextName,
      agent_email: nextEmail,
      deductions_snapshot: freshDeductions,
      gross_earnings: totals.grossEarnings,
      total_deductions: totals.totalDeductions,
      net_salary: totals.netSalary,
    };
  });

  if (updates.length > 0) {
    const { failedCount, firstError } = await runBatchedPayrollUpdates(updates);
    if (failedCount > 0) {
      throw new Error(`فشل مزامنة الخصومات لـ ${failedCount} موظف: ${firstError}`);
    }
  }

  const allRows = [...updatedExisting, ...addedRows].sort((a, b) =>
    String(a.agent_name || "").localeCompare(String(b.agent_name || ""))
  );

  return {
    rows: allRows,
    changedIds,
    addedIds: addedRows.map((r) => r.id),
    latestChangeByAgent,
  };
}

/**
 * Push-syncs ONE agent's live deductions directly into `payroll_entries` for `cycleStart`
 * (called right after adding/cancelling a manual deduction or late penalty).
 * No-op if the cycle has no payroll run yet or is locked.
 */
export async function syncAgentDeductionsToPayroll(
  agentId: string,
  cycleStart: string
): Promise<{ synced: boolean; locked?: boolean }> {
  try {
    const { data: run } = await supabaseAdmin
      .from("payroll_runs")
      .select("*")
      .eq("cycle_start", cycleStart)
      .maybeSingle();

    if (!run) return { synced: false };
    if (run.locked_at) return { synced: false, locked: true };

    const cycleEnd = run.cycle_end || getCycleEnd(cycleStart);
    const { items: freshDeductions } = await buildLiveDeductionsForAgent(
      agentId,
      cycleStart,
      cycleEnd
    );

    const { data: existing } = await supabaseAdmin
      .from("payroll_entries")
      .select("*")
      .eq("run_id", run.id)
      .eq("agent_id", agentId)
      .maybeSingle();

    if (existing) {
      const totals = calculatePayrollTotals({
        basic: Number(existing.basic) || 0,
        bonus: Number(existing.bonus) || 0,
        expenses: Number(existing.expenses) || 0,
        team_management: Number(existing.team_management) || 0,
        training: Number(existing.training) || 0,
        social_insurance: Number(existing.social_insurance) || 0,
        medical_allowance: Number(existing.medical_allowance) || 0,
        systems_data: Array.isArray(existing.systems_data) ? existing.systems_data : [],
        deductions_snapshot: freshDeductions,
      });

      const { error: updErr } = await supabaseAdmin
        .from("payroll_entries")
        .update({
          deductions_snapshot: freshDeductions,
          gross_earnings: totals.grossEarnings,
          total_deductions: totals.totalDeductions,
          net_salary: totals.netSalary,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.id);

      if (updErr) {
        console.error("syncAgentDeductionsToPayroll update error:", updErr.message);
        return { synced: false };
      }
      return { synced: true };
    }

    // No entry yet for this agent in the existing run -> create one if they have active deductions
    if (freshDeductions.length === 0) return { synced: false };

    const [{ data: agent }, { data: def }, userRes] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select("id, full_name, role")
        .eq("id", agentId)
        .in("role", ["agent", "senioragent"])
        .eq("is_active", true)
        .maybeSingle(),
      supabaseAdmin
        .from("payroll_employee_defaults")
        .select("*")
        .eq("agent_id", agentId)
        .maybeSingle(),
      supabaseAdmin.auth.admin.getUserById(agentId),
    ]);

    if (!agent) return { synced: false };

    const email = userRes?.data?.user?.email
      ? userRes.data.user.email.replace(/\s+/g, "").trim()
      : null;
    const basic = Number(def?.basic_salary) || 0;
    const social = Number(def?.social_insurance) || 0;
    const medical = Number(def?.medical_allowance) || 0;
    const totals = calculatePayrollTotals({
      basic,
      bonus: 0,
      expenses: 0,
      team_management: 0,
      training: 0,
      social_insurance: social,
      medical_allowance: medical,
      systems_data: [],
      deductions_snapshot: freshDeductions,
    });

    const { error: insErr } = await supabaseAdmin.from("payroll_entries").upsert(
      {
        run_id: run.id,
        agent_id: agent.id,
        agent_code: def?.agent_code || null,
        agent_name: agent.full_name,
        agent_email: email,
        department: def?.department || "Marketing",
        job_title: def?.job_title || (agent.role === "senioragent" ? "Senior Agent" : "Agent"),
        basic,
        bonus: 0,
        expenses: 0,
        team_management: 0,
        training: 0,
        social_insurance: social,
        medical_allowance: medical,
        systems_data: [],
        deductions_snapshot: freshDeductions,
        gross_earnings: totals.grossEarnings,
        total_deductions: totals.totalDeductions,
        net_salary: totals.netSalary,
      },
      { onConflict: "run_id,agent_id", ignoreDuplicates: true }
    );

    if (insErr) {
      console.error("syncAgentDeductionsToPayroll insert error:", insErr.message);
      return { synced: false };
    }
    return { synced: true };
  } catch (err) {
    console.error("syncAgentDeductionsToPayroll exception:", err);
    return { synced: false };
  }
}

/** Push-syncs multiple agents' live deductions for a cycle (used by the nightly cron job). */
export async function syncAgentsDeductionsToPayroll(
  agentIds: string[],
  cycleStart: string
): Promise<void> {
  const uniqueIds = Array.from(new Set(agentIds)).filter(Boolean);
  if (uniqueIds.length === 0) return;

  for (let i = 0; i < uniqueIds.length; i += 10) {
    const chunk = uniqueIds.slice(i, i + 10);
    await Promise.all(chunk.map((id) => syncAgentDeductionsToPayroll(id, cycleStart)));
  }
}
