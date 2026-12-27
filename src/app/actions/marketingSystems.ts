"use server";

import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin, fetchAllRows } from "@/lib/supabaseAdmin";
import { revalidatePath } from "next/cache";
import {
  extractAllowedSystemIds,
  getExpenseValueForSystem,
  mergeSheetUrlsWithAllowedSystems,
} from "@/lib/systemAssignmentUtils";

export interface MarketingSystem {
  id: string;
  name: string;
  order_index: number;
  is_active: boolean;
  created_at: string;
}

/**
 * Gets the current logged-in user and verifies admin role
 */
async function checkAdminUser() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { authorized: false, error: "يجب تسجيل الدخول أولاً." };
  }

  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();

  if (!profile || profile.role !== "admin") {
    return { authorized: false, error: "هذه العملية متاحة لمدير النظام فقط." };
  }

  return { authorized: true, user };
}

/**
 * Verifies the current user is an active Admin or Senior Agent (Leader)
 */
async function checkAdminOrLeaderUser() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { authorized: false as const, error: "يجب تسجيل الدخول أولاً." };
  }

  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("role, is_active")
    .eq("id", user.id)
    .single();

  if (
    !profile ||
    profile.is_active === false ||
    (profile.role !== "admin" && profile.role !== "senioragent")
  ) {
    return {
      authorized: false as const,
      error: "هذه العملية متاحة لمدير النظام والـ Senior Agent فقط.",
    };
  }

  return { authorized: true as const, user, role: profile.role as string };
}

/**
 * Action: Get all marketing systems (active or all)
 */
export async function getMarketingSystems(activeOnly = true): Promise<MarketingSystem[]> {
  try {
    let query = supabaseAdmin
      .from("marketing_systems")
      .select("*")
      .order("order_index", { ascending: true })
      .order("created_at", { ascending: true });

    if (activeOnly) {
      query = query.eq("is_active", true);
    }

    const { data, error } = await query;
    if (error) {
      console.error("Error fetching marketing systems:", error);
      return [];
    }

    return (data || []) as MarketingSystem[];
  } catch (err) {
    console.error("getMarketingSystems exception:", err);
    return [];
  }
}

/**
 * Action: Create a new marketing system (Admin only)
 * Cannot delete systems later, only add or rename.
 */
export async function createMarketingSystem(input: {
  name: string;
  orderIndex?: number;
}) {
  try {
    const authCheck = await checkAdminUser();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    const trimmedName = input.name?.trim();
    if (!trimmedName) {
      return { success: false, error: "يرجى إدخال اسم السيستم." };
    }

    // Determine order index if not provided
    let orderIndex = input.orderIndex;
    if (orderIndex === undefined || isNaN(orderIndex)) {
      const { data: maxSys } = await supabaseAdmin
        .from("marketing_systems")
        .select("order_index")
        .order("order_index", { ascending: false })
        .limit(1);

      orderIndex = (maxSys && maxSys[0]?.order_index ? Number(maxSys[0].order_index) : 0) + 1;
    }

    const { data: inserted, error } = await supabaseAdmin
      .from("marketing_systems")
      .insert({
        name: trimmedName,
        order_index: orderIndex,
        is_active: true,
      })
      .select()
      .single();

    if (error) {
      console.error("Error creating marketing system:", error);
      return { success: false, error: `فشل إنشاء السيستم: ${error.message}` };
    }

    // Revalidate paths where marketing systems are used
    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/agents");
    revalidatePath("/dashboard/management/agent-systems");
    revalidatePath("/dashboard/management/history");
    revalidatePath("/dashboard/management/edit-requests");
    revalidatePath("/dashboard/logs");
    revalidatePath("/dashboard");
    revalidatePath("/dashboard/admin/marketing-systems");

    return { success: true, system: inserted as MarketingSystem };
  } catch (err: any) {
    console.error("createMarketingSystem exception:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Update an existing marketing system (Admin only)
 * Rule: Systems cannot be deleted, but name and order can be edited.
 */
export async function updateMarketingSystem(input: {
  id: string;
  name?: string;
  orderIndex?: number;
  isActive?: boolean;
}) {
  try {
    const authCheck = await checkAdminUser();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    if (!input.id) {
      return { success: false, error: "معرف السيستم مطلوب." };
    }

    const updatePayload: Record<string, any> = {};

    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (!trimmed) {
        return { success: false, error: "اسم السيستم لا يمكن أن يكون فارغاً." };
      }
      updatePayload.name = trimmed;
    }

    if (input.orderIndex !== undefined && !isNaN(input.orderIndex)) {
      updatePayload.order_index = input.orderIndex;
    }

    if (input.isActive !== undefined) {
      updatePayload.is_active = input.isActive;
    }

    if (Object.keys(updatePayload).length === 0) {
      return { success: false, error: "لا توجد تعديلات لتحديثها." };
    }

    const { data: updated, error } = await supabaseAdmin
      .from("marketing_systems")
      .update(updatePayload)
      .eq("id", input.id)
      .select()
      .single();

    if (error) {
      console.error("Error updating marketing system:", error);
      return { success: false, error: `فشل تعديل السيستم: ${error.message}` };
    }

    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/agents");
    revalidatePath("/dashboard/management/agent-systems");
    revalidatePath("/dashboard/management/history");
    revalidatePath("/dashboard/management/edit-requests");
    revalidatePath("/dashboard/logs");
    revalidatePath("/dashboard");
    revalidatePath("/dashboard/admin/marketing-systems");

    return { success: true, system: updated as MarketingSystem };
  } catch (err: any) {
    console.error("updateMarketingSystem exception:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

export interface AgentSystemsAssignmentItem {
  id: string;
  full_name: string;
  role: string;
  is_active: boolean;
  allowedSystemIds: string[];
  hasExplicitConfig: boolean;
  last30DaysActiveSystemIds: string[];
}

function getLast30DaysBoundsCairo(): { startStr: string; endStr: string } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const now = new Date();
  const endStr = formatter.format(now);
  const startStr = formatter.format(new Date(now.getTime() - 30 * 86400000));
  return { startStr, endStr };
}

/**
 * Action: Fetch all marketing systems and per-agent system assignments (Admin & Senior Agent)
 */
export async function getAgentsSystemsAssignments(): Promise<{
  success: boolean;
  error?: string;
  viewerRole?: string;
  systems: MarketingSystem[];
  agents: AgentSystemsAssignmentItem[];
  period?: { startStr: string; endStr: string };
}> {
  try {
    const auth = await checkAdminOrLeaderUser();
    if (!auth.authorized) {
      return { success: false, error: auth.error, systems: [], agents: [] };
    }

    const { startStr, endStr } = getLast30DaysBoundsCairo();

    const [systems, profilesRes, recentExpenses] = await Promise.all([
      getMarketingSystems(true),
      supabaseAdmin
        .from("profiles")
        .select("id, full_name, role, is_active, sheet_urls")
        .in("role", ["agent", "senioragent"])
        .order("full_name", { ascending: true }),
      fetchAllRows(
        "daily_expenses",
        "agent_id, marketing_expenses, marketing_1, marketing_2, marketing_3",
        (q) => q.gte("expense_date", startStr).lte("expense_date", endStr)
      ),
    ]);

    if (profilesRes.error) {
      return { success: false, error: profilesRes.error.message, systems: [], agents: [] };
    }

    const allSystemIds = systems.map((s) => s.id);
    const expensesByAgent = new Map<string, any[]>();
    for (const exp of recentExpenses || []) {
      const list = expensesByAgent.get(exp.agent_id) || [];
      list.push(exp);
      expensesByAgent.set(exp.agent_id, list);
    }

    const agents: AgentSystemsAssignmentItem[] = (profilesRes.data || []).map((p: any) => {
      const explicit = extractAllowedSystemIds(p.sheet_urls);
      const agentExps = expensesByAgent.get(p.id) || [];
      const activeInLast30 = systems
        .filter((sys) => agentExps.some((e) => getExpenseValueForSystem(e, sys.id) > 0))
        .map((sys) => sys.id);

      return {
        id: p.id,
        full_name: p.full_name,
        role: p.role,
        is_active: p.is_active !== false,
        allowedSystemIds: explicit !== null ? explicit : allSystemIds,
        hasExplicitConfig: explicit !== null,
        last30DaysActiveSystemIds: activeInLast30,
      };
    });

    return {
      success: true,
      viewerRole: auth.role,
      systems,
      agents,
      period: { startStr, endStr },
    };
  } catch (err: any) {
    console.error("getAgentsSystemsAssignments error:", err);
    return {
      success: false,
      error: err.message || "حدث خطأ غير متوقع.",
      systems: [],
      agents: [],
    };
  }
}

/**
 * Action: Update the allowed marketing systems for a single employee (Admin & Senior Agent)
 */
export async function updateAgentAllowedSystems(
  agentId: string,
  allowedSystemIds: string[]
): Promise<{ success: boolean; error?: string; allowedSystemIds?: string[] }> {
  try {
    const auth = await checkAdminOrLeaderUser();
    if (!auth.authorized) {
      return { success: false, error: auth.error };
    }

    if (!agentId) {
      return { success: false, error: "معرف الموظف مطلوب." };
    }

    const { data: profile, error: fetchErr } = await supabaseAdmin
      .from("profiles")
      .select("id, role, sheet_urls")
      .eq("id", agentId)
      .single();

    if (fetchErr || !profile) {
      return { success: false, error: "لم يتم العثور على حساب الموظف." };
    }

    if (profile.role !== "agent" && profile.role !== "senioragent") {
      return { success: false, error: "تخصيص أنظمة التسويق متاح للموظفين والـ Senior Agents فقط." };
    }

    const cleanIds = Array.from(
      new Set((allowedSystemIds || []).filter((id) => typeof id === "string" && id.trim() !== ""))
    );

    const updatedSheetUrls = mergeSheetUrlsWithAllowedSystems(
      profile.sheet_urls,
      undefined,
      cleanIds
    );

    const { error: updErr } = await supabaseAdmin
      .from("profiles")
      .update({ sheet_urls: updatedSheetUrls })
      .eq("id", agentId);

    if (updErr) {
      return { success: false, error: `فشل تحديث الأنظمة المخصصة: ${updErr.message}` };
    }

    revalidatePath("/dashboard", "layout");
    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/logs");
    revalidatePath("/dashboard/agents");
    revalidatePath("/dashboard/management/agent-systems");

    return { success: true, allowedSystemIds: cleanIds };
  } catch (err: any) {
    console.error("updateAgentAllowedSystems error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Auto-configure all agents' allowed marketing systems based on their actual expenses (> 0)
 * recorded in the last 30 days (Admin & Senior Agent).
 */
export async function autoSyncAllowedSystemsFromLastMonth(): Promise<{
  success: boolean;
  error?: string;
  updatedCount?: number;
}> {
  try {
    const auth = await checkAdminOrLeaderUser();
    if (!auth.authorized) {
      return { success: false, error: auth.error };
    }

    const { startStr, endStr } = getLast30DaysBoundsCairo();

    const [systems, profilesRes, recentExpenses] = await Promise.all([
      getMarketingSystems(true),
      supabaseAdmin
        .from("profiles")
        .select("id, role, sheet_urls")
        .in("role", ["agent", "senioragent"]),
      fetchAllRows(
        "daily_expenses",
        "agent_id, marketing_expenses, marketing_1, marketing_2, marketing_3",
        (q) => q.gte("expense_date", startStr).lte("expense_date", endStr)
      ),
    ]);

    if (profilesRes.error) {
      return { success: false, error: profilesRes.error.message };
    }

    const expensesByAgent = new Map<string, any[]>();
    for (const exp of recentExpenses || []) {
      const list = expensesByAgent.get(exp.agent_id) || [];
      list.push(exp);
      expensesByAgent.set(exp.agent_id, list);
    }

    const profiles = profilesRes.data || [];
    let updatedCount = 0;

    for (let i = 0; i < profiles.length; i += 10) {
      const chunk = profiles.slice(i, i + 10);
      const results = await Promise.all(
        chunk.map((p: any) => {
          const agentExps = expensesByAgent.get(p.id) || [];
          const activeIds = systems
            .filter((sys) => agentExps.some((e) => getExpenseValueForSystem(e, sys.id) > 0))
            .map((sys) => sys.id);

          const nextSheetUrls = mergeSheetUrlsWithAllowedSystems(
            p.sheet_urls,
            undefined,
            activeIds
          );

          return supabaseAdmin
            .from("profiles")
            .update({ sheet_urls: nextSheetUrls })
            .eq("id", p.id);
        })
      );

      for (const r of results) {
        if (!r.error) updatedCount++;
      }
    }

    revalidatePath("/dashboard", "layout");
    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/logs");
    revalidatePath("/dashboard/agents");
    revalidatePath("/dashboard/management/agent-systems");

    return { success: true, updatedCount };
  } catch (err: any) {
    console.error("autoSyncAllowedSystemsFromLastMonth error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}
