"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getAvailableCycles, getCairoNow, getCycleEnd, getCycleStart } from "@/lib/penaltyUtils";
import { getCycleLockInfo, syncAgentDeductionsToPayroll } from "@/lib/payrollSync";

const PAYROLL_PATH = "/dashboard/admin/payroll";

export interface PenaltyRecord {
  id: string;
  expense_date: string;
  penalty_number: number;
  amount: number; // original computed amount
  effective_amount: number; // 0 when cancelled
  status: "active" | "cancelled";
  cancelled_at: string | null;
  cancelled_by_name: string | null;
  cancel_reason: string | null;
  email_sent_at: string | null;
  email_error: string | null;
  created_at: string;
}

export interface ManualDeductionRecord {
  id: string;
  amount: number;
  effective_amount: number;
  reason: string;
  deduction_date: string;
  created_by_name: string | null;
  created_at: string;
  status: "active" | "cancelled";
  cancelled_at: string | null;
  cancelled_by_name: string | null;
  cancel_reason: string | null;
}

export interface AgentDeductionSummary {
  id: string;
  full_name: string;
  role: string;
  is_active: boolean;
  lateCount: number;
  autoTotal: number;
  manualTotal: number;
  total: number;
  penalties: PenaltyRecord[];
  manualDeductions: ManualDeductionRecord[];
}

async function getViewer() {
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

  if (!profile || profile.is_active === false) return null;
  return { id: user.id, role: profile.role as string };
}

/**
 * Overview of all agents' deductions for one cycle (the 6th → 5th of next month).
 * Visible to admins and senior agents.
 */
export async function getDeductionsOverview(cycleStart?: string) {
  try {
    const viewer = await getViewer();
    if (!viewer || (viewer.role !== "admin" && viewer.role !== "senioragent")) {
      return { success: false as const, error: "غير مصرح لك بعرض الخصومات." };
    }

    const cycles = getAvailableCycles();
    const selectedCycle = cycleStart && cycles.includes(cycleStart) ? cycleStart : cycles[0];
    const cycleEnd = getCycleEnd(selectedCycle);

    const [profilesRes, penaltiesRes, manualRes, lockInfo] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select("id, full_name, role, is_active")
        .in("role", ["agent", "senioragent"])
        .order("full_name"),
      supabaseAdmin
        .from("late_expense_penalties")
        .select("*")
        .eq("cycle_start", selectedCycle)
        .order("expense_date", { ascending: true }),
      supabaseAdmin
        .from("manual_deductions")
        .select("*")
        .gte("deduction_date", selectedCycle)
        .lte("deduction_date", cycleEnd)
        .order("deduction_date", { ascending: true }),
      getCycleLockInfo(selectedCycle),
    ]);

    if (penaltiesRes.error) throw new Error(penaltiesRes.error.message);
    if (manualRes.error) throw new Error(manualRes.error.message);
    if (profilesRes.error) throw new Error(profilesRes.error.message);

    const penalties = penaltiesRes.data || [];
    const manual = manualRes.data || [];

    // Resolve names of admins who created / cancelled records
    const staffIds = Array.from(
      new Set(
        [
          ...penalties.map((p: any) => p.cancelled_by),
          ...manual.flatMap((m: any) => [m.created_by, m.cancelled_by]),
        ].filter(Boolean)
      )
    ) as string[];

    const staffNames = new Map<string, string>();
    if (staffIds.length > 0) {
      const { data: staff } = await supabaseAdmin.from("profiles").select("id, full_name").in("id", staffIds);
      (staff || []).forEach((s: any) => staffNames.set(s.id, s.full_name));
    }

    const agents: AgentDeductionSummary[] = (profilesRes.data || []).map((p: any) => {
      const agentPenalties: PenaltyRecord[] = penalties
        .filter((r: any) => r.agent_id === p.id)
        .map((r: any) => ({
          id: r.id,
          expense_date: r.expense_date,
          penalty_number: r.penalty_number,
          amount: Number(r.amount) || 0,
          effective_amount: r.status === "active" ? Number(r.amount) || 0 : 0,
          status: r.status,
          cancelled_at: r.cancelled_at,
          cancelled_by_name: r.cancelled_by ? staffNames.get(r.cancelled_by) || null : null,
          cancel_reason: r.cancel_reason,
          email_sent_at: r.email_sent_at,
          email_error: r.email_error,
          created_at: r.created_at,
        }));

      const agentManual: ManualDeductionRecord[] = manual
        .filter((r: any) => r.agent_id === p.id)
        .map((r: any) => ({
          id: r.id,
          amount: Number(r.amount) || 0,
          effective_amount: r.status === "active" ? Number(r.amount) || 0 : 0,
          reason: r.reason,
          deduction_date: r.deduction_date,
          created_by_name: staffNames.get(r.created_by) || null,
          created_at: r.created_at,
          status: r.status,
          cancelled_at: r.cancelled_at,
          cancelled_by_name: r.cancelled_by ? staffNames.get(r.cancelled_by) || null : null,
          cancel_reason: r.cancel_reason,
        }));

      const autoTotal = agentPenalties.reduce((s, r) => s + r.effective_amount, 0);
      const manualTotal = agentManual.reduce((s, r) => s + r.effective_amount, 0);

      return {
        id: p.id,
        full_name: p.full_name,
        role: p.role,
        is_active: p.is_active,
        lateCount: agentPenalties.length,
        autoTotal,
        manualTotal,
        total: autoTotal + manualTotal,
        penalties: agentPenalties,
        manualDeductions: agentManual,
      };
    });

    // Hide inactive agents that have no records in this cycle
    const visibleAgents = agents.filter(
      (a) => a.is_active || a.penalties.length > 0 || a.manualDeductions.length > 0
    );

    return {
      success: true as const,
      role: viewer.role,
      cycles,
      selectedCycle,
      cycleEnd,
      isCycleLocked: lockInfo.locked,
      agents: visibleAgents,
    };
  } catch (err: any) {
    console.error("getDeductionsOverview error:", err);
    return { success: false as const, error: err.message || "حدث خطأ غير متوقع." };
  }
}

async function requireAdmin() {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "admin") return null;
  return viewer;
}

/** Admin only: cancel (zero out) an automatic late penalty. The late stays counted in the sequence. */
export async function cancelPenalty(penaltyId: string, reason: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "هذه العملية متاحة للأدمن فقط." };

    const cleanReason = (reason || "").trim();
    if (!penaltyId) return { success: false, error: "بيانات الخصم غير صحيحة." };
    if (!cleanReason) return { success: false, error: "يرجى كتابة سبب إلغاء الخصم." };

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("late_expense_penalties")
      .select("id, agent_id, cycle_start, status")
      .eq("id", penaltyId)
      .maybeSingle();

    if (fetchErr) return { success: false, error: `فشل قراءة الخصم: ${fetchErr.message}` };
    if (!existing || existing.status !== "active") {
      return { success: false, error: "الخصم غير موجود أو تم إلغاؤه مسبقاً." };
    }

    const lockInfo = await getCycleLockInfo(existing.cycle_start);
    if (lockInfo.locked) {
      return {
        success: false,
        error: `دورة الرواتب (${existing.cycle_start} → ${getCycleEnd(existing.cycle_start)}) مغلقة ومعتمدة. افتح الدورة من صفحة الرواتب أولاً لإلغاء هذا الخصم.`,
      };
    }

    const { data, error } = await supabaseAdmin
      .from("late_expense_penalties")
      .update({
        status: "cancelled",
        cancelled_by: admin.id,
        cancelled_at: new Date().toISOString(),
        cancel_reason: cleanReason,
      })
      .eq("id", penaltyId)
      .eq("status", "active")
      .select("id");

    if (error) return { success: false, error: `فشل إلغاء الخصم: ${error.message}` };
    if (!data || data.length === 0) return { success: false, error: "الخصم غير موجود أو تم إلغاؤه مسبقاً." };

    await syncAgentDeductionsToPayroll(existing.agent_id, existing.cycle_start);

    revalidatePath("/dashboard/management/deductions");
    revalidatePath(PAYROLL_PATH);
    return { success: true };
  } catch (err: any) {
    console.error("cancelPenalty error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/** Admin only: add a manual deduction (independent from the automatic late counter). */
export async function addManualDeduction(input: {
  agentId: string;
  amount: number;
  reason: string;
  deductionDate?: string;
}) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "هذه العملية متاحة للأدمن فقط." };

    const amount = Number(input.amount);
    const reason = (input.reason || "").trim();
    const deductionDate = input.deductionDate || getCairoNow().dateStr;

    if (!input.agentId) return { success: false, error: "يرجى اختيار الموظف." };
    if (!Number.isFinite(amount) || amount <= 0) {
      return { success: false, error: "قيمة الخصم يجب أن تكون رقماً أكبر من الصفر." };
    }
    if (!reason) return { success: false, error: "يرجى كتابة سبب الخصم." };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deductionDate)) {
      return { success: false, error: "تاريخ الخصم غير صحيح." };
    }

    const { data: agent } = await supabaseAdmin
      .from("profiles")
      .select("id, role, full_name, is_active")
      .eq("id", input.agentId)
      .single();

    if (!agent || (agent.role !== "agent" && agent.role !== "senioragent")) {
      return { success: false, error: "الموظف المحدد غير صالح." };
    }
    if (agent.is_active === false) {
      return { success: false, error: "لا يمكن إضافة خصم لموظف موقوف حسابه." };
    }

    const cycleStart = getCycleStart(deductionDate);
    const lockInfo = await getCycleLockInfo(cycleStart);
    if (lockInfo.locked) {
      return {
        success: false,
        error: `دورة الرواتب (${cycleStart} → ${getCycleEnd(cycleStart)}) مغلقة ومعتمدة. اختر تاريخاً في دورة مفتوحة أو افتح الدورة من صفحة الرواتب أولاً.`,
      };
    }

    const { error } = await supabaseAdmin.from("manual_deductions").insert({
      agent_id: input.agentId,
      agent_name: agent.full_name,
      amount,
      reason,
      deduction_date: deductionDate,
      created_by: admin.id,
    });

    if (error) return { success: false, error: `فشل إضافة الخصم: ${error.message}` };

    await syncAgentDeductionsToPayroll(input.agentId, cycleStart);

    revalidatePath("/dashboard/management/deductions");
    revalidatePath(PAYROLL_PATH);
    return { success: true };
  } catch (err: any) {
    console.error("addManualDeduction error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/** Admin only: cancel a manual deduction. */
export async function cancelManualDeduction(deductionId: string, reason: string) {
  try {
    const admin = await requireAdmin();
    if (!admin) return { success: false, error: "هذه العملية متاحة للأدمن فقط." };

    const cleanReason = (reason || "").trim();
    if (!deductionId) return { success: false, error: "بيانات الخصم غير صحيحة." };
    if (!cleanReason) return { success: false, error: "يرجى كتابة سبب إلغاء الخصم." };

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("manual_deductions")
      .select("id, agent_id, deduction_date, status")
      .eq("id", deductionId)
      .maybeSingle();

    if (fetchErr) return { success: false, error: `فشل قراءة الخصم: ${fetchErr.message}` };
    if (!existing || existing.status !== "active") {
      return { success: false, error: "الخصم غير موجود أو تم إلغاؤه مسبقاً." };
    }

    const cycleStart = getCycleStart(existing.deduction_date);
    const lockInfo = await getCycleLockInfo(cycleStart);
    if (lockInfo.locked) {
      return {
        success: false,
        error: `دورة الرواتب (${cycleStart} → ${getCycleEnd(cycleStart)}) مغلقة ومعتمدة. افتح الدورة من صفحة الرواتب أولاً لإلغاء هذا الخصم.`,
      };
    }

    const { data, error } = await supabaseAdmin
      .from("manual_deductions")
      .update({
        status: "cancelled",
        cancelled_by: admin.id,
        cancelled_at: new Date().toISOString(),
        cancel_reason: cleanReason,
      })
      .eq("id", deductionId)
      .eq("status", "active")
      .select("id");

    if (error) return { success: false, error: `فشل إلغاء الخصم: ${error.message}` };
    if (!data || data.length === 0) return { success: false, error: "الخصم غير موجود أو تم إلغاؤه مسبقاً." };

    await syncAgentDeductionsToPayroll(existing.agent_id, cycleStart);

    revalidatePath("/dashboard/management/deductions");
    revalidatePath(PAYROLL_PATH);
    return { success: true };
  } catch (err: any) {
    console.error("cancelManualDeduction error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}
