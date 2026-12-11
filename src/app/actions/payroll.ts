"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { sendPayrollReceiptEmail } from "@/lib/email";
import { getAvailableCycles, getCycleEnd } from "@/lib/penaltyUtils";
import {
  buildPayslipHtml,
  calculatePayrollTotals,
  formatRunLabel,
  round1,
  type PayrollEntryRecord,
  type PayrollRunRecord,
  type PayrollSystemEntry,
} from "@/lib/payrollUtils";
import {
  buildLiveDeductionsForAgent,
  buildLiveDeductionsMap,
  computeChangedAfterEmail,
  getAuthEmailsMap,
  normalizePayrollEntry,
  runBatchedPayrollUpdates,
  syncPayrollRunWithLiveDeductions,
} from "@/lib/payrollSync";

const PAYROLL_PATH = "/dashboard/admin/payroll";

async function requireAdmin() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("role, is_active")
    .eq("id", user.id)
    .single();

  if (!profile || profile.is_active === false || profile.role !== "admin") return null;
  return { id: user.id };
}

function mapRunRecord(r: any): PayrollRunRecord {
  return {
    id: r.id,
    cycle_start: r.cycle_start,
    cycle_end: r.cycle_end,
    label: r.label,
    created_at: r.created_at,
    locked_at: r.locked_at || null,
    locked_by: r.locked_by || null,
  };
}

/** Loads active status map for a list of agent IDs. */
async function getActiveStatusMap(agentIds: string[]): Promise<Map<string, boolean>> {
  const map = new Map<string, boolean>();
  if (agentIds.length === 0) return map;
  const { data } = await supabaseAdmin
    .from("profiles")
    .select("id, is_active")
    .in("id", agentIds);
  for (const p of data || []) {
    map.set(p.id, p.is_active !== false);
  }
  return map;
}

/** Marks email_sent_at and tries to also store sent_net_salary / sent_deductions_total gracefully. */
async function markEmailSent(entryId: string, netSalary: number, totalDeductions: number) {
  const sentAt = new Date().toISOString();
  const { error } = await supabaseAdmin
    .from("payroll_entries")
    .update({
      email_sent_at: sentAt,
      email_error: null,
      sent_net_salary: round1(netSalary),
      sent_deductions_total: round1(totalDeductions),
    })
    .eq("id", entryId);

  if (error && /column|schema cache/i.test(error.message)) {
    // Graceful fallback if the optional SQL migration hasn't been run yet
    await supabaseAdmin
      .from("payroll_entries")
      .update({ email_sent_at: sentAt, email_error: null })
      .eq("id", entryId);
  }
}

/**
 * Admin only: fetch settings, runs list, and entries for the chosen cycle.
 * Automatically syncs live deductions for any unlocked run so the page is NEVER stale.
 */
export async function getPayrollOverview(cycleStart?: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false as const, error: "هذه الصفحة متاحة للأدمن فقط." };

    const [settingsRes, runsRes] = await Promise.all([
      supabaseAdmin.from("payroll_settings").select("*").eq("id", "default").maybeSingle(),
      supabaseAdmin.from("payroll_runs").select("*").order("cycle_start", { ascending: false }),
    ]);

    if (settingsRes.error) throw new Error(settingsRes.error.message);
    if (runsRes.error) throw new Error(runsRes.error.message);

    const runs: PayrollRunRecord[] = (runsRes.data || []).map(mapRunRecord);

    const recentCycles = getAvailableCycles();
    const allCycleStarts = Array.from(
      new Set([...recentCycles, ...runs.map((r) => r.cycle_start)])
    ).sort((a, b) => (a < b ? 1 : -1));

    const selectedCycle =
      cycleStart && /^\d{4}-\d{2}-\d{2}$/.test(cycleStart) ? cycleStart : allCycleStarts[0];
    const cycleEnd = getCycleEnd(selectedCycle);
    const run = runs.find((r) => r.cycle_start === selectedCycle) || null;

    let entries: PayrollEntryRecord[] = [];
    if (run) {
      const { data: rawEntries, error: entriesErr } = await supabaseAdmin
        .from("payroll_entries")
        .select("*")
        .eq("run_id", run.id)
        .order("agent_name", { ascending: true });

      if (entriesErr) throw new Error(entriesErr.message);

      const { rows: syncedRows, latestChangeByAgent } = await syncPayrollRunWithLiveDeductions(
        run,
        rawEntries || [],
        { syncEmployees: true }
      );

      const activeMap = await getActiveStatusMap(syncedRows.map((r) => r.agent_id));
      entries = syncedRows
        .filter((row) => activeMap.get(row.agent_id) === true)
        .map((row) =>
          normalizePayrollEntry(row, {
            is_active: true,
            deductions_changed_after_email: computeChangedAfterEmail(
              row,
              latestChangeByAgent.get(row.agent_id),
              Number(row.net_salary) || 0,
              Number(row.total_deductions) || 0
            ),
          })
        );
    }

    return {
      success: true as const,
      settings: {
        sheetUrl: settingsRes.data?.sheet_url || process.env.PAYROLL_SHEET_URL || "",
        ccEmail: settingsRes.data?.cc_email || "Markelgendy4@gmail.com",
      },
      availableCycles: allCycleStarts,
      selectedCycle,
      cycleEnd,
      run,
      entries,
    };
  } catch (err: any) {
    console.error("getPayrollOverview error:", err);
    return { success: false as const, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Admin only: lightweight live-deductions refresh for an already-open Payroll page.
 * Syncs live deductions without overwriting unsaved inline edits on the client.
 */
export async function getLivePayrollDeductions(runId: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false as const, error: "غير مصرح لك بإجراء هذه العملية." };

    const { data: runRow, error: runErr } = await supabaseAdmin
      .from("payroll_runs")
      .select("*")
      .eq("id", runId)
      .maybeSingle();

    if (runErr || !runRow) {
      return { success: false as const, error: "دورة الرواتب غير موجودة." };
    }

    const run = mapRunRecord(runRow);
    if (run.locked_at) {
      return {
        success: true as const,
        locked: true,
        run,
        updates: [] as {
          id: string;
          deductions_snapshot: PayrollEntryRecord["deductions_snapshot"];
          gross_earnings: number;
          total_deductions: number;
          net_salary: number;
          deductions_changed_after_email: boolean;
        }[],
        addedEntries: [] as PayrollEntryRecord[],
      };
    }

    const { data: rawEntries, error: entriesErr } = await supabaseAdmin
      .from("payroll_entries")
      .select("*")
      .eq("run_id", run.id)
      .order("agent_name", { ascending: true });

    if (entriesErr) throw new Error(entriesErr.message);

    const { rows: syncedRows, addedIds, latestChangeByAgent } =
      await syncPayrollRunWithLiveDeductions(run, rawEntries || [], { syncEmployees: true });

    const activeMap = await getActiveStatusMap(syncedRows.map((r) => r.agent_id));
    const activeRows = syncedRows.filter((r) => activeMap.get(r.agent_id) === true);
    const activeEntryIds = activeRows.map((r) => r.id as string);
    const addedSet = new Set(addedIds);

    const updates = activeRows
      .filter((r) => !addedSet.has(r.id))
      .map((row) => ({
        id: row.id as string,
        deductions_snapshot: Array.isArray(row.deductions_snapshot) ? row.deductions_snapshot : [],
        gross_earnings: round1(Number(row.gross_earnings) || 0),
        total_deductions: round1(Number(row.total_deductions) || 0),
        net_salary: round1(Number(row.net_salary) || 0),
        deductions_changed_after_email: computeChangedAfterEmail(
          row,
          latestChangeByAgent.get(row.agent_id),
          Number(row.net_salary) || 0,
          Number(row.total_deductions) || 0
        ),
      }));

    const addedEntries = activeRows
      .filter((r) => addedSet.has(r.id))
      .map((row) =>
        normalizePayrollEntry(row, {
          is_active: true,
          deductions_changed_after_email: computeChangedAfterEmail(
            row,
            latestChangeByAgent.get(row.agent_id),
            Number(row.net_salary) || 0,
            Number(row.total_deductions) || 0
          ),
        })
      );

    return {
      success: true as const,
      locked: false,
      run,
      activeEntryIds,
      updates,
      addedEntries,
    };
  } catch (err: any) {
    console.error("getLivePayrollDeductions error:", err);
    return { success: false as const, error: err.message || "فشل تحديث الخصومات." };
  }
}

/** Admin only: save Google Sheet Web App URL & default CC email. */
export async function savePayrollSettings(input: { sheetUrl: string; ccEmail: string }) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    const { error } = await supabaseAdmin.from("payroll_settings").upsert({
      id: "default",
      sheet_url: (input.sheetUrl || "").trim() || null,
      cc_email: (input.ccEmail || "").trim() || "Markelgendy4@gmail.com",
      updated_at: new Date().toISOString(),
    });

    if (error) return { success: false, error: `فشل حفظ الإعدادات: ${error.message}` };
    revalidatePath(PAYROLL_PATH);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Admin only: create a monthly payroll run (if missing) and populate / refresh entries
 * from active employees (+ inactive employees with existing entries or cycle deductions),
 * recurring defaults, and live active deductions for the cycle.
 */
export async function preparePayrollRun(cycleStart: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    if (!/^\d{4}-\d{2}-\d{2}$/.test(cycleStart)) {
      return { success: false, error: "تاريخ بداية الدورة غير صحيح." };
    }

    const cycleEnd = getCycleEnd(cycleStart);
    const label = formatRunLabel(cycleEnd);

    // 1. Ensure run exists
    let { data: run } = await supabaseAdmin
      .from("payroll_runs")
      .select("*")
      .eq("cycle_start", cycleStart)
      .maybeSingle();

    if (run?.locked_at) {
      return {
        success: false,
        error: "هذه الدورة مغلقة ومعتمدة (أرشيف). يرجى فتح الدورة أولاً إذا كنت تريد تعديلها.",
      };
    }

    if (!run) {
      const { data: created, error: createErr } = await supabaseAdmin
        .from("payroll_runs")
        .insert({ cycle_start: cycleStart, cycle_end: cycleEnd, label, created_by: admin.id })
        .select("*")
        .single();

      if (createErr || !created) {
        return { success: false, error: `فشل إنشاء دورة الرواتب: ${createErr?.message || ""}` };
      }
      run = created;
    }

    // 2. Load active agents only, defaults, emails, live deductions, and existing entries
    const [agentsRes, defaultsRes, emailsMap, liveDedRes, existingRes] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select("id, full_name, role, is_active")
        .in("role", ["agent", "senioragent"])
        .eq("is_active", true)
        .order("full_name"),
      supabaseAdmin.from("payroll_employee_defaults").select("*"),
      getAuthEmailsMap(),
      buildLiveDeductionsMap(cycleStart, cycleEnd),
      supabaseAdmin.from("payroll_entries").select("*").eq("run_id", run.id),
    ]);

    if (agentsRes.error) throw new Error(agentsRes.error.message);
    if (defaultsRes.error) throw new Error(defaultsRes.error.message);
    if (existingRes.error) throw new Error(existingRes.error.message);

    const deductionsMap = liveDedRes.activeByAgent;
    const defaultsByAgent = new Map<string, any>(
      (defaultsRes.data || []).map((d: any) => [d.agent_id, d])
    );
    const existingByAgent = new Map<string, any>(
      (existingRes.data || []).map((e: any) => [e.agent_id, e])
    );

    const toInsert: any[] = [];
    const toUpdate: { id: string; payload: Record<string, any> }[] = [];

    for (const agent of agentsRes.data || []) {
      const existing = existingByAgent.get(agent.id);
      const deductions = deductionsMap.get(agent.id) || [];

      const def = defaultsByAgent.get(agent.id);
      const email = emailsMap.get(agent.id) || null;

      if (!existing) {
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
          deductions_snapshot: deductions,
          gross_earnings: totals.grossEarnings,
          total_deductions: totals.totalDeductions,
          net_salary: totals.netSalary,
        });
      } else {
        // Refresh deductions & email on existing row, preserving manual edits & systems_data
        const totals = calculatePayrollTotals({
          basic: Number(existing.basic) || 0,
          bonus: Number(existing.bonus) || 0,
          expenses: Number(existing.expenses) || 0,
          team_management: Number(existing.team_management) || 0,
          training: Number(existing.training) || 0,
          social_insurance: Number(existing.social_insurance) || 0,
          medical_allowance: Number(existing.medical_allowance) || 0,
          systems_data: Array.isArray(existing.systems_data) ? existing.systems_data : [],
          deductions_snapshot: deductions,
        });
        toUpdate.push({
          id: existing.id,
          payload: {
            agent_name: agent.full_name,
            agent_email: email || existing.agent_email,
            deductions_snapshot: deductions,
            gross_earnings: totals.grossEarnings,
            total_deductions: totals.totalDeductions,
            net_salary: totals.netSalary,
            updated_at: new Date().toISOString(),
          },
        });
      }
    }

    if (toInsert.length > 0) {
      const { error: insErr } = await supabaseAdmin
        .from("payroll_entries")
        .upsert(toInsert, { onConflict: "run_id,agent_id", ignoreDuplicates: true });
      if (insErr) return { success: false, error: `فشل إضافة موظفي الدورة: ${insErr.message}` };
    }

    if (toUpdate.length > 0) {
      const { failedCount, firstError } = await runBatchedPayrollUpdates(toUpdate);
      if (failedCount > 0) {
        return {
          success: false,
          error: `فشل تحديث بيانات ${failedCount} موظف: ${firstError}`,
        };
      }
    }

    revalidatePath(PAYROLL_PATH);
    return {
      success: true,
      runId: run.id,
      added: toInsert.length,
      refreshed: toUpdate.length,
    };
  } catch (err: any) {
    console.error("preparePayrollRun error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Admin only: fetch dynamic S1..SN leads & commissions from the deployed Apps Script Web App
 * and apply them to the entries in `runId`, ALWAYS recalculating with fresh live deductions.
 */
export async function syncPayrollFromSheet(runId: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    const [{ data: run }, { data: settings }] = await Promise.all([
      supabaseAdmin.from("payroll_runs").select("*").eq("id", runId).maybeSingle(),
      supabaseAdmin.from("payroll_settings").select("sheet_url").eq("id", "default").maybeSingle(),
    ]);

    if (!run) return { success: false, error: "دورة الرواتب غير موجودة." };
    if (run.locked_at) {
      return {
        success: false,
        error: "هذه الدورة مغلقة ومعتمدة. افتح الدورة أولاً قبل سحب بيانات الشيت.",
      };
    }

    const sheetUrl = (settings?.sheet_url || process.env.PAYROLL_SHEET_URL || "").trim();
    if (!sheetUrl) {
      return {
        success: false,
        error: "يرجى إضافة رابط Web App الخاص بشيت الـ Data من زر (إعدادات الشيت) أولاً.",
      };
    }

    const response = await fetch(sheetUrl, { cache: "no-store", redirect: "follow" });
    if (!response.ok) {
      return { success: false, error: `فشل الاتصال بالشيت (HTTP ${response.status}).` };
    }

    let payload: any;
    try {
      payload = await response.json();
    } catch {
      return {
        success: false,
        error: "الشيت لم يُرجع JSON صالح. تأكد إن رابط الـ Web App مضبوط على (Who has access: Anyone).",
      };
    }

    if (!payload?.ok || !Array.isArray(payload.rows)) {
      return { success: false, error: payload?.error || "صيغة بيانات الشيت غير صحيحة." };
    }

    const [{ data: entries, error: entriesErr }, { activeByAgent: deductionsMap }] =
      await Promise.all([
        supabaseAdmin.from("payroll_entries").select("*").eq("run_id", runId),
        buildLiveDeductionsMap(run.cycle_start, run.cycle_end),
      ]);

    if (entriesErr) return { success: false, error: entriesErr.message };

    const activeMap = await getActiveStatusMap((entries || []).map((e: any) => e.agent_id));
    const activeEntries = (entries || []).filter((e: any) => activeMap.get(e.agent_id) === true);

    // Build lookup indexes (email -> entry, name -> entry, code -> entry if unique)
    const byEmail = new Map<string, any>();
    const byName = new Map<string, any>();
    const byCode = new Map<string, any>();
    const dupCodes = new Set<string>();

    for (const e of activeEntries) {
      if (e.agent_email) byEmail.set(e.agent_email.replace(/\s+/g, "").trim().toLowerCase(), e);
      if (e.agent_name) byName.set(e.agent_name.trim().toLowerCase(), e);
      if (e.agent_code) {
        const c = e.agent_code.trim().toLowerCase();
        if (byCode.has(c)) dupCodes.add(c);
        else byCode.set(c, e);
      }
    }

    let matchedCount = 0;
    const unmatchedNames: string[] = [];
    const updates: { id: string; payload: Record<string, any> }[] = [];
    const now = new Date().toISOString();

    for (const row of payload.rows) {
      const emailKey = String(row.email || "").replace(/\s+/g, "").trim().toLowerCase();
      const nameKey = String(row.agent_name || "").trim().toLowerCase();
      const codeKey = String(row.agent_code || "").trim().toLowerCase();

      const match =
        (emailKey && byEmail.get(emailKey)) ||
        (nameKey && byName.get(nameKey)) ||
        (codeKey && !dupCodes.has(codeKey) && byCode.get(codeKey));

      if (!match) {
        if (row.agent_name) unmatchedNames.push(row.agent_name);
        continue;
      }

      const systemsData: PayrollSystemEntry[] = Array.isArray(row.systems)
        ? row.systems
            .map((s: any) => ({
              system: Number(s.system),
              leads: round1(Number(s.leads) || 0),
              comm_monthly: round1(Number(s.comm_monthly) || 0),
              comm_last_month: round1(Number(s.comm_last_month) || 0),
            }))
            .filter((s: PayrollSystemEntry) => Number.isFinite(s.system) && s.system > 0)
        : [];

      const freshDeductions = deductionsMap.get(match.agent_id) || [];

      const totals = calculatePayrollTotals({
        basic: Number(match.basic) || 0,
        bonus: Number(match.bonus) || 0,
        expenses: Number(match.expenses) || 0,
        team_management: Number(match.team_management) || 0,
        training: Number(match.training) || 0,
        social_insurance: Number(match.social_insurance) || 0,
        medical_allowance: Number(match.medical_allowance) || 0,
        systems_data: systemsData,
        deductions_snapshot: freshDeductions,
      });

      const nextCode = match.agent_code || (row.agent_code ? String(row.agent_code).trim() : null);
      const nextDept = match.department || row.department || "Marketing";
      const nextTitle = match.job_title || row.job_title || "Agent";

      updates.push({
        id: match.id,
        payload: {
          agent_code: nextCode,
          department: nextDept,
          job_title: nextTitle,
          systems_data: systemsData,
          deductions_snapshot: freshDeductions,
          gross_earnings: totals.grossEarnings,
          total_deductions: totals.totalDeductions,
          net_salary: totals.netSalary,
          updated_at: now,
        },
      });

      matchedCount++;
    }

    if (updates.length > 0) {
      const { failedCount, firstError } = await runBatchedPayrollUpdates(updates);
      if (failedCount > 0) {
        return {
          success: false,
          error: `فشل حفظ بيانات الشيت لـ ${failedCount} موظف: ${firstError}`,
        };
      }
    }

    revalidatePath(PAYROLL_PATH);
    return {
      success: true,
      matchedCount,
      systemsDetected: (payload.systems || []) as number[],
      unmatchedNames,
    };
  } catch (err: any) {
    console.error("syncPayrollFromSheet error:", err);
    return { success: false, error: err.message || "فشل سحب البيانات من الشيت." };
  }
}

/** Admin only: edit an agent's payroll entry and optionally save fixed fields as defaults. */
export async function updatePayrollEntry(
  entryId: string,
  patch: {
    agent_code?: string;
    department?: string;
    job_title?: string;
    basic: number;
    bonus: number;
    expenses: number;
    team_management: number;
    training: number;
    social_insurance: number;
    medical_allowance: number;
    systems_data?: PayrollSystemEntry[];
    saveAsDefaults?: boolean;
  }
) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("payroll_entries")
      .select("*")
      .eq("id", entryId)
      .single();

    if (fetchErr || !existing) return { success: false, error: "سجل الموظف غير موجود." };

    const { data: run } = await supabaseAdmin
      .from("payroll_runs")
      .select("*")
      .eq("id", existing.run_id)
      .single();

    if (run?.locked_at) {
      return {
        success: false,
        error: "هذه الدورة مغلقة ومعتمدة ولا يمكن تعديلها. افتح الدورة أولاً.",
      };
    }

    const num = (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? round1(n) : 0;
    };

    const basic = num(patch.basic);
    const bonus = num(patch.bonus);
    const expenses = num(patch.expenses);
    const teamManagement = num(patch.team_management);
    const training = num(patch.training);
    const socialInsurance = num(patch.social_insurance);
    const medicalAllowance = num(patch.medical_allowance);
    const rawSystems =
      patch.systems_data ?? (Array.isArray(existing.systems_data) ? existing.systems_data : []);
    const systemsData: PayrollSystemEntry[] = rawSystems.map((s: any) => ({
      system: Number(s.system) || 1,
      leads: round1(Number(s.leads) || 0),
      comm_monthly: round1(Number(s.comm_monthly) || 0),
      comm_last_month: round1(Number(s.comm_last_month) || 0),
    }));

    // Always pull live deductions so saving an edit never preserves stale deductions
    const liveDed = run
      ? await buildLiveDeductionsForAgent(existing.agent_id, run.cycle_start, run.cycle_end)
      : {
          items: Array.isArray(existing.deductions_snapshot) ? existing.deductions_snapshot : [],
          latestChangeAt: null,
        };

    const totals = calculatePayrollTotals({
      basic,
      bonus,
      expenses,
      team_management: teamManagement,
      training,
      social_insurance: socialInsurance,
      medical_allowance: medicalAllowance,
      systems_data: systemsData,
      deductions_snapshot: liveDed.items,
    });

    const agentCode =
      patch.agent_code !== undefined ? patch.agent_code.trim() || null : existing.agent_code;
    const department =
      patch.department !== undefined ? patch.department.trim() || "Marketing" : existing.department;
    const jobTitle =
      patch.job_title !== undefined ? patch.job_title.trim() || "Agent" : existing.job_title;

    const now = new Date().toISOString();
    const { data: updatedRow, error: updErr } = await supabaseAdmin
      .from("payroll_entries")
      .update({
        agent_code: agentCode,
        department,
        job_title: jobTitle,
        basic,
        bonus,
        expenses,
        team_management: teamManagement,
        training,
        social_insurance: socialInsurance,
        medical_allowance: medicalAllowance,
        systems_data: systemsData,
        deductions_snapshot: liveDed.items,
        gross_earnings: totals.grossEarnings,
        total_deductions: totals.totalDeductions,
        net_salary: totals.netSalary,
        updated_at: now,
      })
      .eq("id", entryId)
      .select("*")
      .single();

    if (updErr) return { success: false, error: `فشل تحديث السجل: ${updErr.message}` };

    if (patch.saveAsDefaults !== false) {
      await supabaseAdmin.from("payroll_employee_defaults").upsert({
        agent_id: existing.agent_id,
        agent_code: agentCode,
        department,
        job_title: jobTitle,
        basic_salary: basic,
        social_insurance: socialInsurance,
        medical_allowance: medicalAllowance,
        updated_at: now,
      });
    }

    revalidatePath(PAYROLL_PATH);
    return {
      success: true,
      entry: updatedRow
        ? normalizePayrollEntry(updatedRow, {
            deductions_changed_after_email: computeChangedAfterEmail(
              updatedRow,
              liveDed.latestChangeAt,
              totals.netSalary,
              totals.totalDeductions
            ),
          })
        : undefined,
    };
  } catch (err: any) {
    console.error("updatePayrollEntry error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Admin only: bulk-save inline edits (used by auto-save & manual save) with live deductions.
 * Returns `updatedEntries` so the client updates its saved baseline without wiping newer keystrokes.
 */
export async function bulkUpdatePayrollEntries(
  items: {
    id: string;
    basic: number;
    bonus: number;
    expenses: number;
    team_management: number;
    training: number;
    social_insurance: number;
    medical_allowance: number;
  }[],
  saveAsDefaults: boolean = true
) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false as const, error: "غير مصرح لك بإجراء هذه العملية." };
    if (!items || items.length === 0) {
      return { success: true as const, updatedCount: 0, updatedEntries: [] as PayrollEntryRecord[] };
    }

    const ids = items.map((i) => i.id);
    const { data: existingRows, error: fetchErr } = await supabaseAdmin
      .from("payroll_entries")
      .select("*")
      .in("id", ids);

    if (fetchErr) return { success: false as const, error: fetchErr.message };
    if (!existingRows || existingRows.length === 0) {
      return { success: true as const, updatedCount: 0, updatedEntries: [] as PayrollEntryRecord[] };
    }

    const runId = existingRows[0].run_id;
    const { data: run } = await supabaseAdmin
      .from("payroll_runs")
      .select("*")
      .eq("id", runId)
      .single();

    if (run?.locked_at) {
      return {
        success: false as const,
        error: "هذه الدورة مغلقة ومعتمدة ولا يمكن حفظ تعديلات عليها.",
      };
    }

    // Fetch fresh live deductions once for the whole batch
    const liveDedRes = run
      ? await buildLiveDeductionsMap(run.cycle_start, run.cycle_end)
      : { activeByAgent: new Map(), latestChangeByAgent: new Map() };

    const existingMap = new Map<string, any>(existingRows.map((r: any) => [r.id, r]));
    const num = (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? round1(n) : 0;
    };

    const now = new Date().toISOString();
    const defaultsBatch: any[] = [];
    const updates: { id: string; payload: Record<string, any> }[] = [];
    const updatedEntries: PayrollEntryRecord[] = [];

    for (const item of items) {
      const existing = existingMap.get(item.id);
      if (!existing) continue;

      const basic = num(item.basic);
      const bonus = num(item.bonus);
      const expenses = num(item.expenses);
      const teamManagement = num(item.team_management);
      const training = num(item.training);
      const socialInsurance = num(item.social_insurance);
      const medicalAllowance = num(item.medical_allowance);

      const systemsData = Array.isArray(existing.systems_data) ? existing.systems_data : [];
      const freshDeductions = run
        ? liveDedRes.activeByAgent.get(existing.agent_id) || []
        : Array.isArray(existing.deductions_snapshot)
        ? existing.deductions_snapshot
        : [];

      const totals = calculatePayrollTotals({
        basic,
        bonus,
        expenses,
        team_management: teamManagement,
        training,
        social_insurance: socialInsurance,
        medical_allowance: medicalAllowance,
        systems_data: systemsData,
        deductions_snapshot: freshDeductions,
      });

      const payload = {
        basic,
        bonus,
        expenses,
        team_management: teamManagement,
        training,
        social_insurance: socialInsurance,
        medical_allowance: medicalAllowance,
        deductions_snapshot: freshDeductions,
        gross_earnings: totals.grossEarnings,
        total_deductions: totals.totalDeductions,
        net_salary: totals.netSalary,
        updated_at: now,
      };

      updates.push({ id: item.id, payload });

      updatedEntries.push(
        normalizePayrollEntry(
          { ...existing, ...payload },
          {
            deductions_changed_after_email: computeChangedAfterEmail(
              existing,
              liveDedRes.latestChangeByAgent.get(existing.agent_id),
              totals.netSalary,
              totals.totalDeductions
            ),
          }
        )
      );

      if (saveAsDefaults) {
        defaultsBatch.push({
          agent_id: existing.agent_id,
          agent_code: existing.agent_code || null,
          department: existing.department || "Marketing",
          job_title: existing.job_title || "Agent",
          basic_salary: basic,
          social_insurance: socialInsurance,
          medical_allowance: medicalAllowance,
          updated_at: now,
        });
      }
    }

    const { failedCount, firstError } = await runBatchedPayrollUpdates(updates);
    if (failedCount > 0) {
      return { success: false as const, error: `فشل حفظ بعض التعديلات: ${firstError}` };
    }

    if (saveAsDefaults && defaultsBatch.length > 0) {
      await supabaseAdmin.from("payroll_employee_defaults").upsert(defaultsBatch);
    }

    revalidatePath(PAYROLL_PATH);
    return { success: true as const, updatedCount: updates.length, updatedEntries };
  } catch (err: any) {
    console.error("bulkUpdatePayrollEntries error:", err);
    return { success: false as const, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/** Admin only: lock/finalize a payroll run so historical numbers stay frozen as an archive. */
export async function lockPayrollRun(runId: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    const { data: run } = await supabaseAdmin
      .from("payroll_runs")
      .select("*")
      .eq("id", runId)
      .single();

    if (!run) return { success: false, error: "دورة الرواتب غير موجودة." };
    if (run.locked_at) return { success: true };

    // Final live sync before freezing the archive
    const { data: rawEntries } = await supabaseAdmin
      .from("payroll_entries")
      .select("*")
      .eq("run_id", run.id);

    await syncPayrollRunWithLiveDeductions(run, rawEntries || [], { syncEmployees: true });

    const { error } = await supabaseAdmin
      .from("payroll_runs")
      .update({
        locked_at: new Date().toISOString(),
        locked_by: admin.id,
        updated_at: new Date().toISOString(),
      })
      .eq("id", runId);

    if (error) {
      if (/column|schema cache/i.test(error.message)) {
        return {
          success: false,
          error:
            "عمود إغلاق الدورة (locked_at) غير موجود بعد في قاعدة البيانات. يرجى تشغيل ملف scratch/payroll_sync_and_lock.sql في Supabase SQL Editor.",
        };
      }
      return { success: false, error: `فشل إغلاق الدورة: ${error.message}` };
    }

    revalidatePath(PAYROLL_PATH);
    return { success: true };
  } catch (err: any) {
    console.error("lockPayrollRun error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/** Admin only: unlock a finalized payroll run to allow edits & live deduction syncing again. */
export async function unlockPayrollRun(runId: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    const { error } = await supabaseAdmin
      .from("payroll_runs")
      .update({
        locked_at: null,
        locked_by: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", runId);

    if (error) {
      if (/column|schema cache/i.test(error.message)) {
        return {
          success: false,
          error:
            "عمود إغلاق الدورة (locked_at) غير موجود بعد في قاعدة البيانات. يرجى تشغيل ملف scratch/payroll_sync_and_lock.sql في Supabase SQL Editor.",
        };
      }
      return { success: false, error: `فشل فتح الدورة: ${error.message}` };
    }

    revalidatePath(PAYROLL_PATH);
    return { success: true };
  } catch (err: any) {
    console.error("unlockPayrollRun error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/** Admin only: send a payslip email to a single agent (always syncs live deductions first if unlocked). */
export async function sendPayrollEmailSingle(entryId: string, forceResend: boolean = false) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    const [{ data: rawEntry }, { data: settings }] = await Promise.all([
      supabaseAdmin.from("payroll_entries").select("*").eq("id", entryId).single(),
      supabaseAdmin.from("payroll_settings").select("cc_email").eq("id", "default").maybeSingle(),
    ]);

    if (!rawEntry) return { success: false, error: "سجل الموظف غير موجود." };

    const { data: agentProf } = await supabaseAdmin
      .from("profiles")
      .select("is_active")
      .eq("id", rawEntry.agent_id)
      .single();
    if (agentProf?.is_active === false) {
      return { success: false, error: "هذا الموظف موقوف حسابه ولا يمكن إرسال إيميل قبض له." };
    }

    if (rawEntry.email_sent_at && !forceResend) {
      return { success: false, error: "تم إرسال الإيميل لهذا الموظف مسبقاً." };
    }
    if (!rawEntry.agent_email) {
      return { success: false, error: "لا يوجد بريد إلكتروني مسجل لهذا الموظف." };
    }

    const { data: run } = await supabaseAdmin
      .from("payroll_runs")
      .select("*")
      .eq("id", rawEntry.run_id)
      .single();

    // Final safety sync: guarantee the payslip includes the very latest deductions before sending
    let latestRaw = rawEntry;
    if (run && !run.locked_at) {
      const { items: freshDeductions } = await buildLiveDeductionsForAgent(
        rawEntry.agent_id,
        run.cycle_start,
        run.cycle_end
      );
      const totals = calculatePayrollTotals({
        basic: Number(rawEntry.basic) || 0,
        bonus: Number(rawEntry.bonus) || 0,
        expenses: Number(rawEntry.expenses) || 0,
        team_management: Number(rawEntry.team_management) || 0,
        training: Number(rawEntry.training) || 0,
        social_insurance: Number(rawEntry.social_insurance) || 0,
        medical_allowance: Number(rawEntry.medical_allowance) || 0,
        systems_data: Array.isArray(rawEntry.systems_data) ? rawEntry.systems_data : [],
        deductions_snapshot: freshDeductions,
      });

      const patch = {
        deductions_snapshot: freshDeductions,
        gross_earnings: totals.grossEarnings,
        total_deductions: totals.totalDeductions,
        net_salary: totals.netSalary,
        updated_at: new Date().toISOString(),
      };
      await supabaseAdmin.from("payroll_entries").update(patch).eq("id", entryId);
      latestRaw = { ...rawEntry, ...patch };
    }

    const entry = normalizePayrollEntry(latestRaw);
    const html = buildPayslipHtml(entry, run?.label || "");

    try {
      await sendPayrollReceiptEmail({
        to: entry.agent_email!,
        cc: settings?.cc_email || "Markelgendy4@gmail.com",
        html,
      });

      await markEmailSent(entryId, entry.net_salary, entry.total_deductions);

      revalidatePath(PAYROLL_PATH);
      return { success: true };
    } catch (mailErr: any) {
      const msg = String(mailErr?.message || mailErr).slice(0, 500);
      await supabaseAdmin.from("payroll_entries").update({ email_error: msg }).eq("id", entryId);
      revalidatePath(PAYROLL_PATH);
      return { success: false, error: `فشل الإرسال: ${msg}` };
    }
  } catch (err: any) {
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Admin only: send payslip emails to all unsent agents in a run whose net_salary > 0.
 * Always syncs live deductions across the run right before sending (when unlocked).
 */
export async function sendPayrollEmailsAll(runId: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    const [{ data: run }, { data: rawEntries }, { data: settings }] = await Promise.all([
      supabaseAdmin.from("payroll_runs").select("*").eq("id", runId).single(),
      supabaseAdmin.from("payroll_entries").select("*").eq("run_id", runId),
      supabaseAdmin.from("payroll_settings").select("cc_email").eq("id", "default").maybeSingle(),
    ]);

    if (!run) return { success: false, error: "دورة الرواتب غير موجودة." };

    // Final safety sync across the run before bulk emailing
    const { rows: syncedAll } = await syncPayrollRunWithLiveDeductions(run, rawEntries || []);
    const syncedUnsent = syncedAll.filter((r) => !r.email_sent_at);

    const { data: activeProfiles } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("is_active", true);
    const activeIds = new Set<string>((activeProfiles || []).map((p: any) => p.id));

    const cc = settings?.cc_email || "Markelgendy4@gmail.com";
    let sent = 0;
    let failed = 0;
    let skipped = 0;

    for (const raw of syncedUnsent) {
      if (raw.email_sent_at) continue;
      const entry = normalizePayrollEntry(raw);
      if (!activeIds.has(entry.agent_id) || !entry.agent_email || Math.floor(entry.net_salary) <= 0) {
        skipped++;
        continue;
      }

      try {
        const html = buildPayslipHtml(entry, run.label);
        await sendPayrollReceiptEmail({ to: entry.agent_email, cc, html });
        await markEmailSent(entry.id, entry.net_salary, entry.total_deductions);
        sent++;
      } catch (mailErr: any) {
        failed++;
        await supabaseAdmin
          .from("payroll_entries")
          .update({ email_error: String(mailErr?.message || mailErr).slice(0, 500) })
          .eq("id", entry.id);
      }
    }

    revalidatePath(PAYROLL_PATH);
    return { success: true, sent, failed, skipped };
  } catch (err: any) {
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}
