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
  type PayrollDeductionItem,
  type PayrollEntryRecord,
  type PayrollRunRecord,
  type PayrollSystemEntry,
} from "@/lib/payrollUtils";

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

/** Fetches all auth users' emails keyed by user id (handles up to 1000 users). */
async function getAuthEmailsMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const { data } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  for (const u of data?.users || []) {
    if (u.id && u.email) {
      map.set(u.id, u.email.replace(/\s+/g, "").trim());
    }
  }
  return map;
}

/** Builds the per-agent deductions snapshot for a cycle (active late penalties + active manual deductions). */
async function buildDeductionsMap(
  cycleStart: string,
  cycleEnd: string
): Promise<Map<string, PayrollDeductionItem[]>> {
  const [penaltiesRes, manualRes] = await Promise.all([
    supabaseAdmin
      .from("late_expense_penalties")
      .select("agent_id, expense_date, penalty_number, amount, status")
      .eq("cycle_start", cycleStart)
      .eq("status", "active")
      .order("penalty_number", { ascending: true }),
    supabaseAdmin
      .from("manual_deductions")
      .select("agent_id, deduction_date, reason, amount, status")
      .gte("deduction_date", cycleStart)
      .lte("deduction_date", cycleEnd)
      .eq("status", "active")
      .order("deduction_date", { ascending: true }),
  ]);

  if (penaltiesRes.error) throw new Error(penaltiesRes.error.message);
  if (manualRes.error) throw new Error(manualRes.error.message);

  const map = new Map<string, PayrollDeductionItem[]>();
  const push = (agentId: string, item: PayrollDeductionItem) => {
    const arr = map.get(agentId) || [];
    arr.push(item);
    map.set(agentId, arr);
  };

  for (const p of penaltiesRes.data || []) {
    push(p.agent_id, {
      kind: "auto",
      label: `تأخير #${p.penalty_number} (${p.expense_date})`,
      amount: Number(p.amount) || 0,
      date: p.expense_date,
      penalty_number: p.penalty_number,
    });
  }

  for (const m of manualRes.data || []) {
    push(m.agent_id, {
      kind: "manual",
      label: m.reason,
      amount: Number(m.amount) || 0,
      date: m.deduction_date,
    });
  }

  return map;
}

function normalizeEntry(row: any): PayrollEntryRecord {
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
  };
}

/** Admin only: fetch settings, runs list, and entries for the chosen cycle. */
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

    const runs: PayrollRunRecord[] = (runsRes.data || []).map((r: any) => ({
      id: r.id,
      cycle_start: r.cycle_start,
      cycle_end: r.cycle_end,
      label: r.label,
      created_at: r.created_at,
    }));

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
      entries = (rawEntries || []).map(normalizeEntry);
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
 * from active employees, recurring defaults, and active deductions for the cycle.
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

    // 2. Load active agents, defaults, emails, deductions, and existing entries
    const [agentsRes, defaultsRes, emailsMap, deductionsMap, existingRes] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select("id, full_name, role")
        .in("role", ["agent", "senioragent"])
        .eq("is_active", true)
        .order("full_name"),
      supabaseAdmin.from("payroll_employee_defaults").select("*"),
      getAuthEmailsMap(),
      buildDeductionsMap(cycleStart, cycleEnd),
      supabaseAdmin.from("payroll_entries").select("*").eq("run_id", run.id),
    ]);

    if (agentsRes.error) throw new Error(agentsRes.error.message);
    if (defaultsRes.error) throw new Error(defaultsRes.error.message);
    if (existingRes.error) throw new Error(existingRes.error.message);

    const defaultsByAgent = new Map<string, any>((defaultsRes.data || []).map((d: any) => [d.agent_id, d]));
    const existingByAgent = new Map<string, any>((existingRes.data || []).map((e: any) => [e.agent_id, e]));

    const toInsert: any[] = [];
    const toUpdate: { id: string; payload: any }[] = [];

    for (const agent of agentsRes.data || []) {
      const def = defaultsByAgent.get(agent.id);
      const email = emailsMap.get(agent.id) || null;
      const deductions = deductionsMap.get(agent.id) || [];
      const existing = existingByAgent.get(agent.id);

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
      const { error: insErr } = await supabaseAdmin.from("payroll_entries").insert(toInsert);
      if (insErr) return { success: false, error: `فشل إضافة موظفي الدورة: ${insErr.message}` };
    }

    await Promise.all(
      toUpdate.map((u) => supabaseAdmin.from("payroll_entries").update(u.payload).eq("id", u.id))
    );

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
 * and apply them to the entries in `runId`.
 */
export async function syncPayrollFromSheet(runId: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    const { data: settings } = await supabaseAdmin
      .from("payroll_settings")
      .select("sheet_url")
      .eq("id", "default")
      .maybeSingle();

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

    const { data: entries, error: entriesErr } = await supabaseAdmin
      .from("payroll_entries")
      .select("*")
      .eq("run_id", runId);

    if (entriesErr) return { success: false, error: entriesErr.message };

    // Build lookup indexes (email -> entry, name -> entry, code -> entry if unique)
    const byEmail = new Map<string, any>();
    const byName = new Map<string, any>();
    const byCode = new Map<string, any>();
    const dupCodes = new Set<string>();

    for (const e of entries || []) {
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

      const totals = calculatePayrollTotals({
        basic: Number(match.basic) || 0,
        bonus: Number(match.bonus) || 0,
        expenses: Number(match.expenses) || 0,
        team_management: Number(match.team_management) || 0,
        training: Number(match.training) || 0,
        social_insurance: Number(match.social_insurance) || 0,
        medical_allowance: Number(match.medical_allowance) || 0,
        systems_data: systemsData,
        deductions_snapshot: Array.isArray(match.deductions_snapshot) ? match.deductions_snapshot : [],
      });

      const nextCode = match.agent_code || (row.agent_code ? String(row.agent_code).trim() : null);
      const nextDept = match.department || row.department || "Marketing";
      const nextTitle = match.job_title || row.job_title || "Agent";

      await supabaseAdmin
        .from("payroll_entries")
        .update({
          agent_code: nextCode,
          department: nextDept,
          job_title: nextTitle,
          systems_data: systemsData,
          gross_earnings: totals.grossEarnings,
          total_deductions: totals.totalDeductions,
          net_salary: totals.netSalary,
          updated_at: new Date().toISOString(),
        })
        .eq("id", match.id);

      matchedCount++;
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
    const rawSystems = patch.systems_data ?? (Array.isArray(existing.systems_data) ? existing.systems_data : []);
    const systemsData: PayrollSystemEntry[] = rawSystems.map((s: any) => ({
      system: Number(s.system) || 1,
      leads: round1(Number(s.leads) || 0),
      comm_monthly: round1(Number(s.comm_monthly) || 0),
      comm_last_month: round1(Number(s.comm_last_month) || 0),
    }));
    const deductionsSnapshot = Array.isArray(existing.deductions_snapshot) ? existing.deductions_snapshot : [];

    const totals = calculatePayrollTotals({
      basic,
      bonus,
      expenses,
      team_management: teamManagement,
      training,
      social_insurance: socialInsurance,
      medical_allowance: medicalAllowance,
      systems_data: systemsData,
      deductions_snapshot: deductionsSnapshot,
    });

    const agentCode = patch.agent_code !== undefined ? patch.agent_code.trim() || null : existing.agent_code;
    const department = patch.department !== undefined ? patch.department.trim() || "Marketing" : existing.department;
    const jobTitle = patch.job_title !== undefined ? patch.job_title.trim() || "Agent" : existing.job_title;

    const { error: updErr } = await supabaseAdmin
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
        gross_earnings: totals.grossEarnings,
        total_deductions: totals.totalDeductions,
        net_salary: totals.netSalary,
        updated_at: new Date().toISOString(),
      })
      .eq("id", entryId);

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
        updated_at: new Date().toISOString(),
      });
    }

    revalidatePath(PAYROLL_PATH);
    return { success: true };
  } catch (err: any) {
    console.error("updatePayrollEntry error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Admin only: bulk-save inline edits for multiple payroll entries in one action.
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
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };
    if (!items || items.length === 0) return { success: true, updatedCount: 0 };

    const ids = items.map((i) => i.id);
    const { data: existingRows, error: fetchErr } = await supabaseAdmin
      .from("payroll_entries")
      .select("*")
      .in("id", ids);

    if (fetchErr) return { success: false, error: fetchErr.message };

    const existingMap = new Map<string, any>((existingRows || []).map((r: any) => [r.id, r]));
    const num = (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? round1(n) : 0;
    };

    const now = new Date().toISOString();
    const defaultsBatch: any[] = [];
    const updates: PromiseLike<any>[] = [];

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
      const deductionsSnapshot = Array.isArray(existing.deductions_snapshot)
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
        deductions_snapshot: deductionsSnapshot,
      });

      updates.push(
        supabaseAdmin
          .from("payroll_entries")
          .update({
            basic,
            bonus,
            expenses,
            team_management: teamManagement,
            training,
            social_insurance: socialInsurance,
            medical_allowance: medicalAllowance,
            gross_earnings: totals.grossEarnings,
            total_deductions: totals.totalDeductions,
            net_salary: totals.netSalary,
            updated_at: now,
          })
          .eq("id", item.id)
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

    const results = await Promise.all(updates);
    const failed = results.find((r) => r.error);
    if (failed?.error) {
      return { success: false, error: `فشل حفظ بعض التعديلات: ${failed.error.message}` };
    }

    if (saveAsDefaults && defaultsBatch.length > 0) {
      await supabaseAdmin.from("payroll_employee_defaults").upsert(defaultsBatch);
    }

    revalidatePath(PAYROLL_PATH);
    return { success: true, updatedCount: updates.length };
  } catch (err: any) {
    console.error("bulkUpdatePayrollEntries error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/** Admin only: send a payslip email to a single agent. */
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
      .select("label")
      .eq("id", rawEntry.run_id)
      .single();

    const entry = normalizeEntry(rawEntry);
    const html = buildPayslipHtml(entry, run?.label || "");

    try {
      await sendPayrollReceiptEmail({
        to: entry.agent_email!,
        cc: settings?.cc_email || "Markelgendy4@gmail.com",
        html,
      });

      await supabaseAdmin
        .from("payroll_entries")
        .update({ email_sent_at: new Date().toISOString(), email_error: null })
        .eq("id", entryId);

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

/** Admin only: send payslip emails to all unsent agents in a run whose net_salary > 0. */
export async function sendPayrollEmailsAll(runId: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };

    const [{ data: run }, { data: rawEntries }, { data: settings }] = await Promise.all([
      supabaseAdmin.from("payroll_runs").select("label").eq("id", runId).single(),
      supabaseAdmin
        .from("payroll_entries")
        .select("*")
        .eq("run_id", runId)
        .is("email_sent_at", null),
      supabaseAdmin.from("payroll_settings").select("cc_email").eq("id", "default").maybeSingle(),
    ]);

    if (!run) return { success: false, error: "دورة الرواتب غير موجودة." };

    const { data: activeProfiles } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("is_active", true);
    const activeIds = new Set<string>((activeProfiles || []).map((p: any) => p.id));

    const cc = settings?.cc_email || "Markelgendy4@gmail.com";
    let sent = 0;
    let failed = 0;
    let skipped = 0;

    for (const raw of rawEntries || []) {
      const entry = normalizeEntry(raw);
      if (!activeIds.has(entry.agent_id) || !entry.agent_email || Math.floor(entry.net_salary) <= 0) {
        skipped++;
        continue;
      }

      try {
        const html = buildPayslipHtml(entry, run.label);
        await sendPayrollReceiptEmail({ to: entry.agent_email, cc, html });
        await supabaseAdmin
          .from("payroll_entries")
          .update({ email_sent_at: new Date().toISOString(), email_error: null })
          .eq("id", entry.id);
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
