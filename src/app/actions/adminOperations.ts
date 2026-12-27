"use server";

import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin, fetchAllRows } from "@/lib/supabaseAdmin";
import { revalidatePath } from "next/cache";
import { getAgentCurrentCustody } from "@/app/actions/operations";
import { buildFullMarketingExpensesMap } from "@/lib/systemAssignmentUtils";

export interface AdminFundRequest {
  id: string;
  agent_id: string;
  wallet_id: string;
  request_date: string;
  amount_requested: number;
  amount_approved: number | null;
  status: "pending" | "approved" | "rejected";
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  wallet_balance: number;
  wallet_remaining_limit?: number;
  multi_wallet_balances?: Record<string, { balance: number; remainingLimit: number }>;
  is_multi_wallet?: boolean;
  multi_wallet_data?: any;
  agent: {
    full_name: string;
  } | null;
  wallet: {
    id: string;
    phone_number: string;
    start_of_month_balance: number;
  } | null;
  reviewer: {
    full_name: string;
  } | null;
}

export interface AdminAgentOption {
  id: string;
  full_name: string;
}

import {
  FundRequestEditRecord,
  extractFundRequestEditHistory,
  extractFundRequestWallets,
  buildApprovedSumsByWallet,
  getApprovedAmountForWallet,
  fundRequestMatchesWalletPhones,
} from "@/lib/fundUtils";

export interface EditExpenseRequestData {
  id: string;
  expense_id: string | null;
  agent_id: string;
  created_at: string;
  status: "pending" | "approved" | "rejected";
  requested_changes: {
    is_new_expense?: boolean;
    expense_date?: string;
    total_amount: number;
    marketing_expenses?: Record<string, number>;
    marketing_1: number;
    marketing_2: number;
    marketing_3: number;
    personal_expense: number;
    transfers: { to_agent_id: string; amount: number }[];
    total_cash?: number;
    cash_after_expenses?: number;
    wallets_balances?: { wallet_id: string; phone_number: string; balance: number }[];
  };
  original_transfers: {
    id: string;
    amount: number;
    to_agent_id: string;
    to_agent: {
      full_name: string;
    } | null;
  }[];
  agent: {
    full_name: string;
  } | null;
  expense: {
    id: string;
    agent_id: string;
    expense_date: string;
    personal_expense: number;
    marketing_expenses?: Record<string, number>;
    marketing_1: number;
    marketing_2: number;
    marketing_3: number;
    total_amount: number;
    total_cash?: number;
    cash_after_expenses?: number;
    wallets_balances?: { wallet_id: string; phone_number: string; balance: number }[];
  } | null;
}

/**
 * Gets the current logged-in user on the server side
 */
async function getCurrentUser() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user;
}

/**
 * Returns the authenticated active user with their role from `profiles`, or null if unauthenticated/deactivated.
 */
async function getAuthenticatedViewer(): Promise<{
  id: string;
  role: string;
  full_name: string;
} | null> {
  const user = await getCurrentUser();
  if (!user) return null;

  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("id, role, full_name, is_active")
    .eq("id", user.id)
    .single();

  if (!profile || profile.is_active === false) return null;
  return {
    id: profile.id,
    role: profile.role,
    full_name: profile.full_name || "",
  };
}

function sumMarketingFromChanges(
  obj?: Record<string, any> | null,
  m1?: number | null,
  m2?: number | null,
  m3?: number | null
): number {
  if (obj && typeof obj === "object" && Object.keys(obj).length > 0) {
    return Object.values(obj).reduce((a: number, b: any) => a + (Number(b) || 0), 0);
  }
  return (Number(m1) || 0) + (Number(m2) || 0) + (Number(m3) || 0);
}

/**
 * Server-side validation of amounts, active recipients, and live custody balance
 * right before approving an edit request or past-date expense request.
 */
async function validateExpenseApprovalOnCommit(params: {
  agentId: string;
  resolvedChanges: any;
  custodyBeforeReport: number;
}): Promise<string | null> {
  const { agentId, resolvedChanges, custodyBeforeReport } = params;
  if (!resolvedChanges) return "بيانات التقرير المقترحة غير صالحة.";

  const totalAmount = Number(resolvedChanges.total_amount ?? 0);
  const personalExpense = Number(resolvedChanges.personal_expense ?? 0);
  const mObj =
    resolvedChanges.marketing_expenses && typeof resolvedChanges.marketing_expenses === "object"
      ? resolvedChanges.marketing_expenses
      : {};
  const marketingValues =
    Object.keys(mObj).length > 0
      ? Object.values(mObj).map((v) => Number(v))
      : [
          Number(resolvedChanges.marketing_1 ?? 0),
          Number(resolvedChanges.marketing_2 ?? 0),
          Number(resolvedChanges.marketing_3 ?? 0),
        ];

  const isBad = (n: number) => !Number.isFinite(n) || n < 0;
  if (isBad(totalAmount) || isBad(personalExpense) || marketingValues.some(isBad)) {
    return "قيم المصروفات المقترحة يجب أن تكون أرقاماً صحيحة وغير سالبة.";
  }

  const rawTransfers: Array<{ to_agent_id: string; amount: number }> = Array.isArray(
    resolvedChanges.transfers
  )
    ? resolvedChanges.transfers
    : [];

  const seenRecipients = new Set<string>();
  let transfersSum = 0;

  for (const t of rawTransfers) {
    const amt = Number(t.amount);
    if (!t.to_agent_id || !Number.isFinite(amt) || amt <= 0) {
      return "مبلغ تحويل العهدة المقترح غير صالح.";
    }
    if (t.to_agent_id === agentId) {
      return "لا يمكن للموظف تحويل عهدة لنفسه.";
    }
    if (seenRecipients.has(t.to_agent_id)) {
      return "يوجد تكرار لنفس الزميل المستلم في تحويلات العهدة.";
    }
    seenRecipients.add(t.to_agent_id);
    transfersSum += amt;
  }

  if (seenRecipients.size > 0) {
    const recIds = Array.from(seenRecipients);
    const { data: recipients, error: recErr } = await supabaseAdmin
      .from("profiles")
      .select("id, full_name, is_active")
      .in("id", recIds);

    if (recErr) return "حدث خطأ أثناء التحقق من حسابات مستلمي العهدة.";
    const recMap = new Map<string, any>((recipients || []).map((r: any) => [r.id, r]));
    for (const id of recIds) {
      const rec = recMap.get(id);
      if (!rec) return "أحد الزملاء المحددين لاستلام العهدة غير موجود.";
      if (rec.is_active === false) {
        return `لا يمكن اعتماد التحويل لأن حساب المستلم (${rec.full_name}) موقوف حالياً.`;
      }
    }
  }

  if (transfersSum > 0) {
    const expensesSum = personalExpense + marketingValues.reduce((a, b) => a + b, 0);
    const availableForTransfers = Math.max(0, custodyBeforeReport - expensesSum);
    if (transfersSum - availableForTransfers > 0.001) {
      return `لا يمكن اعتماد الطلب: إجمالي تحويلات العهدة (${transfersSum.toLocaleString("en-US")} ج.م) يتجاوز العهدة المتاحة حالياً للموظف (${availableForTransfers.toLocaleString("en-US")} ج.م) بعد خصم مصروفات التقرير.`;
    }
  }

  return null;
}

/**
 * Creates a notification in the database for the user
 */
async function createNotification(userId: string, title: string, message: string) {
  try {
    await supabaseAdmin.from("notifications").insert({
      user_id: userId,
      title,
      message,
      is_read: false,
    });
  } catch (err) {
    console.error("createNotification error:", err);
  }
}

/**
 * Action: Get all fund requests and agents for administrative listing and filtering
 */
export async function getAdminFundRequests() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    // 1. Fetch user role to verify allowed roles
    const supabase = await createClient();
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (profileError || !profile || (profile.role !== "admin" && profile.role !== "accountant")) {
      return { success: false, error: "غير مصرح لك بدخول هذه الصفحة." };
    }

    // 2. Fetch all requests with joined tables
    const { data: requests, error: requestsError } = await supabaseAdmin
      .from("fund_requests")
      .select(`
        *,
        agent:profiles!fund_requests_agent_id_fkey(full_name),
        wallet:wallets(id, phone_number, start_of_month_balance),
        reviewer:profiles!fund_requests_approved_by_fkey(full_name)
      `)
      .eq("status", "pending")
      .order("created_at", { ascending: false });

    if (requestsError) {
      console.error("Error fetching fund requests:", requestsError);
      return { success: false, error: "حدث خطأ أثناء جلب طلبات شحن الرصيد." };
    }

    // 3. Fetch wallets and calculate smart balances
    const { data: wallets, error: walletsError } = await supabaseAdmin
      .from("wallets")
      .select("id, start_of_month_balance");

    if (walletsError) {
      console.error("Error fetching wallets for balances:", walletsError);
      return { success: false, error: "حدث خطأ أثناء حساب أرصدة المحافظ." };
    }

    // Determine current month's bounds in Egypt timezone (Africa/Cairo)
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
    });
    const parts = formatter.formatToParts(new Date());
    const year = parts.find((p) => p.type === "year")?.value;
    const month = parts.find((p) => p.type === "month")?.value;

    if (!year || !month) {
      return { success: false, error: "فشل حساب الشهر الحالي." };
    }

    const startOfMonth = `${year}-${month}-01`;
    const lastDay = new Date(Number(year), Number(month), 0).getDate();
    const endOfMonth = `${year}-${month}-${String(lastDay).padStart(2, "0")}`;

    // Fetch approved requests in the current month (including multi-wallet breakdowns) to calculate current balances
    const approvedRequests = await fetchAllRows(
      "fund_requests",
      "wallet_id, amount_approved, is_multi_wallet, multi_wallet_data",
      (q) =>
        q
          .eq("status", "approved")
          .gte("request_date", startOfMonth)
          .lte("request_date", endOfMonth)
    );

    const approvedByWallet = buildApprovedSumsByWallet(approvedRequests);

    // Create a dictionary of current calculated balances for wallets
    const walletBalances: Record<string, number> = {};
    for (const w of wallets) {
      const starting = Number(w.start_of_month_balance) || 0;
      const approvedSum = approvedByWallet[w.id] || 0;
      walletBalances[w.id] = starting + approvedSum;
    }

    // Blend wallet balances into requests data (including per-wallet balances for multi-wallet requests)
    const formattedRequests: AdminFundRequest[] = (requests || []).map((req: any) => {
      const balance = walletBalances[req.wallet_id] || 0;
      const remainingLimit = Math.max(0, 200000 - balance);
      let multiWalletBalances: Record<string, { balance: number; remainingLimit: number }> | undefined =
        undefined;

      if (req.is_multi_wallet && Array.isArray(req.multi_wallet_data)) {
        multiWalletBalances = {};
        for (const item of extractFundRequestWallets(req)) {
          if (item.wallet_id) {
            const wBal = walletBalances[item.wallet_id] || 0;
            multiWalletBalances[item.wallet_id] = {
              balance: wBal,
              remainingLimit: Math.max(0, 200000 - wBal),
            };
          }
        }
      }

      return {
        ...req,
        wallet_balance: balance,
        wallet_remaining_limit: remainingLimit,
        ...(multiWalletBalances ? { multi_wallet_balances: multiWalletBalances } : {}),
      };
    });

    // Sort: pending first, then newest to oldest
    formattedRequests.sort((a, b) => {
      if (a.status === "pending" && b.status !== "pending") return -1;
      if (a.status !== "pending" && b.status === "pending") return 1;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });

    // 4. Fetch all active agents/senioragents for filtering dropdown
    const { data: agents, error: agentsError } = await supabaseAdmin
      .from("profiles")
      .select("id, full_name")
      .in("role", ["agent", "senioragent"])
      .eq("is_active", true)
      .order("full_name");

    if (agentsError) {
      console.error("Error fetching agents for dropdown:", agentsError);
      return { success: false, error: "حدث خطأ أثناء جلب قائمة الموظفين للفلاتر." };
    }

    return {
      success: true,
      requests: formattedRequests,
      agents: (agents || []) as AdminAgentOption[],
    };
  } catch (err: any) {
    console.error("getAdminFundRequests error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Get details of a single fund request
 */
export async function getSingleFundRequest(requestId: string) {
  try {
    const viewer = await getAuthenticatedViewer();
    if (!viewer) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    const { data: request, error: requestError } = await supabaseAdmin
      .from("fund_requests")
      .select(`
        *,
        agent:profiles!fund_requests_agent_id_fkey(full_name),
        wallet:wallets(id, phone_number, start_of_month_balance),
        reviewer:profiles!fund_requests_approved_by_fkey(full_name)
      `)
      .eq("id", requestId)
      .single();

    if (requestError || !request) {
      return { success: false, error: "لم يتم العثور على طلب شحن الرصيد." };
    }

    const isStaff =
      viewer.role === "admin" || viewer.role === "accountant" || viewer.role === "senioragent";
    if (!isStaff && request.agent_id !== viewer.id) {
      return { success: false, error: "غير مصرح لك بعرض هذا الطلب." };
    }

    // Calculate smart balance (both primary wallet and multi-wallet breakdown if applicable)
    let walletBalance = 0;
    let multiWalletBalances: Record<string, { balance: number; remainingLimit: number }> | undefined =
      undefined;

    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
    });
    const parts = formatter.formatToParts(new Date());
    const year = parts.find((p) => p.type === "year")?.value;
    const month = parts.find((p) => p.type === "month")?.value;

    if (year && month) {
      const startOfMonth = `${year}-${month}-01`;
      const lastDay = new Date(Number(year), Number(month), 0).getDate();
      const endOfMonth = `${year}-${month}-${String(lastDay).padStart(2, "0")}`;

      const [{ data: agentWallets }, { data: approvedRequests }] = await Promise.all([
        supabaseAdmin
          .from("wallets")
          .select("id, start_of_month_balance")
          .eq("agent_id", request.agent_id),
        supabaseAdmin
          .from("fund_requests")
          .select("wallet_id, amount_approved, is_multi_wallet, multi_wallet_data")
          .eq("status", "approved")
          .eq("agent_id", request.agent_id)
          .gte("request_date", startOfMonth)
          .lte("request_date", endOfMonth),
      ]);

      const approvedByWallet = buildApprovedSumsByWallet(approvedRequests || []);
      const balancesById: Record<string, number> = {};
      for (const w of agentWallets || []) {
        balancesById[w.id] = (Number(w.start_of_month_balance) || 0) + (approvedByWallet[w.id] || 0);
      }

      if (request.wallet_id) {
        walletBalance = balancesById[request.wallet_id] || 0;
      }

      if (request.is_multi_wallet && Array.isArray(request.multi_wallet_data)) {
        multiWalletBalances = {};
        for (const item of extractFundRequestWallets(request)) {
          if (item.wallet_id) {
            const wBal = balancesById[item.wallet_id] || 0;
            multiWalletBalances[item.wallet_id] = {
              balance: wBal,
              remainingLimit: Math.max(0, 200000 - wBal),
            };
          }
        }
      }
    }

    const remainingLimit = Math.max(0, 200000 - walletBalance);
    const formattedRequest: AdminFundRequest = {
      ...request,
      wallet_balance: walletBalance,
      wallet_remaining_limit: remainingLimit,
      ...(multiWalletBalances ? { multi_wallet_balances: multiWalletBalances } : {}),
    };

    return { success: true, request: formattedRequest };
  } catch (err: any) {
    console.error("getSingleFundRequest error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Review a pending fund request (Approve or Reject)
 */
export async function reviewFundRequest(
  requestId: string,
  status: "approved" | "rejected",
  approvedAmount?: number,
  multiApprovedBreakdown?: Array<{ walletId: string; amountApproved: number }>,
  approvalDate?: string
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    // 1. Verify user profile and role (admin or accountant)
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (profileError || !profile || (profile.role !== "admin" && profile.role !== "accountant")) {
      return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };
    }

    if (!requestId) {
      return { success: false, error: "معرف الطلب غير صحيح." };
    }

    // 2. Fetch original request details to check its status
    const { data: request, error: requestError } = await supabaseAdmin
      .from("fund_requests")
      .select("status, amount_requested, wallet_id, agent_id, is_multi_wallet, multi_wallet_data")
      .eq("id", requestId)
      .single();

    if (requestError || !request) {
      return { success: false, error: "لم يتم العثور على طلب شحن الرصيد." };
    }

    if (request.status !== "pending") {
      return { success: false, error: "تمت مراجعة واتخاذ قرار بشأن هذا الطلب مسبقاً." };
    }

    // 3. Prepare update data payload
    const nowIso = new Date().toISOString();
    const updateData: any = {
      status,
      approved_by: user.id,
      approved_at: nowIso, // System timestamp for "توقيت الإجراء"
    };

    // If the accountant entered a custom transaction date, save it in request_date for "التاريخ"
    if (status === "approved") {
      if (!approvalDate) {
        return { success: false, error: "يرجى تحديد تاريخ التحويل / الاعتماد." };
      }
      updateData.request_date = approvalDate;
    }

    if (status === "approved") {
      if (request.is_multi_wallet && Array.isArray(request.multi_wallet_data)) {
        const validWalletItems = extractFundRequestWallets(request);
        const auditItems = request.multi_wallet_data.filter((item: any) => item && item.__audit);

        if (multiApprovedBreakdown && Array.isArray(multiApprovedBreakdown) && multiApprovedBreakdown.length > 0) {
          // Explicit individual amounts flow
          let totalApproved = 0;
          const updatedMultiData: any[] = [];

          for (const item of validWalletItems) {
            const breakdownItem = multiApprovedBreakdown.find((b) => b.walletId === item.wallet_id);
            const itemApproved = breakdownItem ? breakdownItem.amountApproved : 0;
            totalApproved += itemApproved;

            updatedMultiData.push({
              ...item,
              amount_approved: itemApproved,
            });
          }

          if (totalApproved <= 0) {
            return { success: false, error: "يجب أن يكون إجمالي المبلغ المعتمد أكبر من الصفر." };
          }

          updateData.amount_approved = totalApproved;
          updateData.multi_wallet_data = [...updatedMultiData, ...auditItems];
        } else {
          // Fallback to proportional distribution flow if not provided
          const finalAmount = approvedAmount !== undefined ? approvedAmount : request.amount_requested;
          if (isNaN(finalAmount) || finalAmount <= 0) {
            return { success: false, error: "يجب إدخال مبلغ معتمد صحيح أكبر من الصفر." };
          }
          updateData.amount_approved = finalAmount;

          const ratio = finalAmount / request.amount_requested;
          const updatedMultiData: any[] = [];

          for (const item of validWalletItems) {
            const itemApproved = Math.round((item.amount_requested || item.amount) * ratio * 100) / 100;
            updatedMultiData.push({
              ...item,
              amount_approved: itemApproved,
            });
          }
          updateData.multi_wallet_data = [...updatedMultiData, ...auditItems];
        }
      } else {
        // Single wallet flow
        const finalAmount = approvedAmount !== undefined ? approvedAmount : request.amount_requested;
        if (isNaN(finalAmount) || finalAmount <= 0) {
          return { success: false, error: "يجب إدخال مبلغ معتمد صحيح أكبر من الصفر." };
        }
        updateData.amount_approved = finalAmount;
      }
    } else {
      updateData.amount_approved = 0;
      if (request.is_multi_wallet && Array.isArray(request.multi_wallet_data)) {
        updateData.multi_wallet_data = request.multi_wallet_data.map((item: any) =>
          item && item.__audit
            ? item
            : {
                ...item,
                amount_approved: 0,
              }
        );
      }
    }

    // 4. Update the DB row using admin client
    const { error: updateError } = await supabaseAdmin
      .from("fund_requests")
      .update(updateData)
      .eq("id", requestId);

    if (updateError) {
      console.error("Error updating fund request status:", updateError);
      return { success: false, error: `فشل تسجيل القرار في قاعدة البيانات: ${updateError.message}` };
    }

    // 5. Create notifications
    const title = status === "approved" ? "تم قبول طلب شحن الرصيد" : "تم رفض طلب شحن الرصيد";
    const message = status === "approved"
      ? `تمت الموافقة على طلب شحن الرصيد الخاص بك بقيمة ${updateData.amount_approved} ج.م`
      : `تم رفض طلب شحن الرصيد الخاص بك`;
    await createNotification(request.agent_id, title, message);

    revalidatePath("/dashboard/admin/fund-requests");
    revalidatePath("/dashboard/management/history");
    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/logs");

    return { success: true };
  } catch (err: any) {
    console.error("reviewFundRequest error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Edit an approved fund request (amount, date, notes, breakdown)
 * Only allowed for accountants and admins
 */
export async function editApprovedFundRequest({
  requestId,
  newAmount,
  newDate,
  notes,
  multiBreakdown,
}: {
  requestId: string;
  newAmount: number;
  newDate?: string;
  notes: string;
  multiBreakdown?: Array<{ walletId: string; amountApproved: number }>;
}) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    // 1. Verify user profile and role (admin or accountant)
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("id, full_name, role")
      .eq("id", user.id)
      .single();

    if (profileError || !profile || (profile.role !== "admin" && profile.role !== "accountant")) {
      return { success: false, error: "غير مصرح لك بتعديل طلبات الأموال. هذه الصلاحية للمحاسب والمدير فقط." };
    }

    if (!requestId) {
      return { success: false, error: "معرف الطلب غير صحيح." };
    }

    if (!notes || !notes.trim()) {
      return { success: false, error: "يرجى كتابة سبب / ملاحظات التعديل لتسجيلها في سجل العمليات." };
    }

    if (typeof newAmount !== "number" || isNaN(newAmount) || newAmount <= 0) {
      return { success: false, error: "يرجى إدخال مبلغ صحيح أكبر من الصفر." };
    }

    // 2. Fetch original request
    const { data: request, error: requestError } = await supabaseAdmin
      .from("fund_requests")
      .select("*, agent:profiles!fund_requests_agent_id_fkey(full_name)")
      .eq("id", requestId)
      .single();

    if (requestError || !request) {
      return { success: false, error: "لم يتم العثور على طلب شحن الرصيد." };
    }

    if (request.status !== "approved") {
      return { success: false, error: "لا يمكن تعديل هذا الطلب لأنه ليس في حالة معتمد." };
    }

    const oldAmount = Number(request.amount_approved) || Number(request.amount_requested) || 0;
    const oldDate = request.request_date;
    const resolvedNewDate = newDate?.trim() || oldDate;
    const delta = newAmount - oldAmount;
    const nowIso = new Date().toISOString();

    const existingHistory = extractFundRequestEditHistory(request.multi_wallet_data);

    // Build the new edit record
    const newRecord: FundRequestEditRecord = {
      id: crypto.randomUUID(),
      edited_at: nowIso,
      edited_by: user.id,
      editor_name: profile.full_name || (profile.role === "accountant" ? "المحاسب" : "المدير"),
      editor_role: profile.role,
      old_amount: oldAmount,
      new_amount: newAmount,
      difference: delta,
      old_date: oldDate,
      new_date: resolvedNewDate,
      notes: notes.trim(),
    };

    let updatedMultiData: any;

    if (request.is_multi_wallet && Array.isArray(request.multi_wallet_data)) {
      const walletItems = request.multi_wallet_data.filter((item: any) => item && !item.__audit);
      const oldBreakdown = walletItems.map((w: any) => ({
        wallet_id: w.wallet_id,
        phone_number: w.phone_number,
        amount_approved: Number(w.amount_approved) || 0,
      }));

      if (multiBreakdown && Array.isArray(multiBreakdown)) {
        walletItems.forEach((w: any) => {
          const match = multiBreakdown.find((b) => b.walletId === w.wallet_id);
          if (match) {
            w.amount_approved = match.amountApproved;
          }
        });
      }

      const newBreakdown = walletItems.map((w: any) => ({
        wallet_id: w.wallet_id,
        phone_number: w.phone_number,
        amount_approved: Number(w.amount_approved) || 0,
      }));

      newRecord.old_breakdown = oldBreakdown;
      newRecord.new_breakdown = newBreakdown;

      updatedMultiData = [
        ...walletItems,
        {
          __audit: true,
          edit_history: [newRecord, ...existingHistory],
        },
      ];
    } else {
      updatedMultiData = {
        ...(typeof request.multi_wallet_data === "object" && request.multi_wallet_data !== null && !Array.isArray(request.multi_wallet_data)
          ? request.multi_wallet_data
          : {}),
        edit_history: [newRecord, ...existingHistory],
      };
    }

    // 3. Update fund_requests
    const { error: updateError } = await supabaseAdmin
      .from("fund_requests")
      .update({
        amount_approved: newAmount,
        request_date: resolvedNewDate,
        multi_wallet_data: updatedMultiData,
      })
      .eq("id", requestId);

    if (updateError) {
      console.error("Error updating fund request after edit:", updateError);
      return { success: false, error: `فشل حفظ التعديل في قاعدة البيانات: ${updateError.message}` };
    }

    // 4. Send notification to the agent if amount or date changed
    try {
      const agentTitle = "تم تعديل مبلغ طلب شحن الرصيد";
      const agentMsg = `قام المحاسب بتعديل مبلغ شحن الرصيد المعتمد ليصبح ${newAmount.toLocaleString("en-US")} ج.م (تاريخ: ${resolvedNewDate}). ملاحظات: ${notes.trim()}`;
      await createNotification(request.agent_id, agentTitle, agentMsg);
    } catch (notifErr) {
      console.error("Notification error on fund request edit:", notifErr);
    }

    revalidatePath("/dashboard/management/history");
    revalidatePath("/dashboard/admin/fund-requests");
    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/logs");
    revalidatePath("/dashboard");

    return { success: true, record: newRecord };
  } catch (err: any) {
    console.error("editApprovedFundRequest error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Get all fund requests that have been edited (for dedicated tab / audit view)
 */
export async function getAdminEditedFundRequests(): Promise<{
  success: boolean;
  error?: string;
  data: any[];
}> {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية", data: [] };
    }

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (!profile || (profile.role !== "admin" && profile.role !== "accountant")) {
      return { success: false, error: "غير مصرح بالعملية", data: [] };
    }

    const { data, error } = await supabaseAdmin
      .from("fund_requests")
      .select(`
        *,
        agent:profiles!fund_requests_agent_id_fkey(id, full_name),
        wallet:wallets(phone_number),
        reviewer:profiles!fund_requests_approved_by_fkey(full_name)
      `)
      .eq("status", "approved")
      .not("multi_wallet_data", "is", null)
      .order("created_at", { ascending: false });

    if (error) throw error;

    // Filter to those that actually have edit_history entries
    const editedRequests = (data || [])
      .map((req: any) => {
        const history = extractFundRequestEditHistory(req.multi_wallet_data);
        return {
          ...req,
          editHistory: history,
        };
      })
      .filter((req: any) => req.editHistory.length > 0)
      .sort((a: any, b: any) => {
        const timeA = new Date(a.editHistory[0]?.edited_at || a.created_at).getTime();
        const timeB = new Date(b.editHistory[0]?.edited_at || b.created_at).getTime();
        return timeB - timeA;
      });

    return {
      success: true,
      data: editedRequests,
    };
  } catch (err: any) {
    console.error("getAdminEditedFundRequests error:", err);
    return { success: false, error: err.message, data: [] };
  }
}

/**
 * Action: Get all pending edit expense requests with joined tables and original transfers
 */
export async function getPendingEditRequests() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    // 1. Verify user profile and role (admin or senioragent)
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (profileError || !profile || (profile.role !== "admin" && profile.role !== "senioragent")) {
      return { success: false, error: "غير مصرح لك بدخول هذه الصفحة." };
    }

    // 2. Fetch all pending edit requests
    const { data: requests, error: requestsError } = await supabaseAdmin
      .from("edit_expense_requests")
      .select(`
        *,
        agent:profiles!edit_expense_requests_agent_id_fkey(full_name),
        expense:daily_expenses(*)
      `)
      .eq("status", "pending")
      .order("created_at", { ascending: false });

    if (requestsError) {
      console.error("Error fetching edit requests:", requestsError);
      return { success: false, error: "حدث خطأ أثناء جلب طلبات تعديل المصاريف." };
    }

    // 3. Batch-fetch original transfers for all requests that reference an existing expense_id (single query)
    const expenseIds = Array.from(
      new Set((requests || []).map((r: any) => r.expense_id).filter(Boolean))
    ) as string[];

    const transfersByExpenseId = new Map<string, any[]>();
    if (expenseIds.length > 0) {
      const { data: allTransfers, error: transfersError } = await supabaseAdmin
        .from("expense_transfers")
        .select(`
          id,
          expense_id,
          amount,
          to_agent_id,
          to_agent:profiles!expense_transfers_to_agent_id_fkey(full_name)
        `)
        .in("expense_id", expenseIds);

      if (transfersError) {
        console.warn("Error batch-fetching transfers for pending edit requests:", transfersError);
      } else {
        for (const t of allTransfers || []) {
          const arr = transfersByExpenseId.get(t.expense_id) || [];
          arr.push(t);
          transfersByExpenseId.set(t.expense_id, arr);
        }
      }
    }

    const requestDataList: EditExpenseRequestData[] = (requests || []).map((req: any) => ({
      ...req,
      original_transfers: req.expense_id ? transfersByExpenseId.get(req.expense_id) || [] : [],
    }));

    // 4. Fetch all active agents/senioragents for filtering dropdown
    const { data: agents, error: agentsError } = await supabaseAdmin
      .from("profiles")
      .select("id, full_name")
      .in("role", ["agent", "senioragent"])
      .eq("is_active", true)
      .order("full_name");

    if (agentsError) {
      console.error("Error fetching agents for dropdown:", agentsError);
    }

    return {
      success: true,
      requests: requestDataList,
      agents: (agents || []) as AdminAgentOption[],
    };
  } catch (err: any) {
    console.error("getPendingEditRequests error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Review pending edit expense request (Approve or Reject)
 */
export async function reviewEditRequest(
  requestId: string,
  expenseId: string | null,
  status: "approved" | "rejected",
  newChanges?: any
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    // 1. Verify user profile and role (admin or senioragent)
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (profileError || !profile || (profile.role !== "admin" && profile.role !== "senioragent")) {
      return { success: false, error: "غير مصرح لك بإجراء هذه العملية." };
    }

    if (!requestId) {
      return { success: false, error: "بيانات الطلب غير صحيحة." };
    }

    // 2. Fetch the request to verify pending status
    const { data: editReq, error: editReqError } = await supabaseAdmin
      .from("edit_expense_requests")
      .select("status, agent_id, expense_id, requested_changes")
      .eq("id", requestId)
      .single();

    if (editReqError || !editReq) {
      return { success: false, error: "لم يتم العثور على الطلب." };
    }

    if (editReq.status !== "pending") {
      return { success: false, error: "تمت مراجعة هذا الطلب بالفعل مسبقاً." };
    }

    const resolvedChanges = newChanges || editReq.requested_changes;
    const resolvedExpenseId = expenseId || editReq.expense_id;
    const isNewPastExpense = Boolean(resolvedChanges?.is_new_expense || !resolvedExpenseId);

    // 3-A. Handle New Past-Date Expense Request (creating a new daily_expenses row upon approval)
    if (isNewPastExpense) {
      const targetDate = resolvedChanges?.expense_date;
      if (!targetDate) {
        return { success: false, error: "تاريخ التقرير المطلوب إضافته غير موجود في بيانات الطلب." };
      }

      let createdExpenseId: string | null = null;

      if (status === "approved") {
        // Ensure no daily_expenses record was already added for this agent & date
        const { data: existingDaily, error: dupCheckErr } = await supabaseAdmin
          .from("daily_expenses")
          .select("id")
          .eq("agent_id", editReq.agent_id)
          .eq("expense_date", targetDate)
          .maybeSingle();

        if (dupCheckErr) {
          return { success: false, error: "حدث خطأ أثناء التحقق من عدم وجود مصاريف مكررة." };
        }

        if (existingDaily) {
          return {
            success: false,
            error: `يوجد بالفعل تقرير مصاريف مسجل لهذا الموظف في تاريخ (${targetDate}). لا يمكن اعتماد تقريرين لنفس اليوم.`,
          };
        }

        // Re-validate live custody & active recipients before committing approval
        const liveCustody = await getAgentCurrentCustody(editReq.agent_id);
        const approvalValidationErr = await validateExpenseApprovalOnCommit({
          agentId: editReq.agent_id,
          resolvedChanges,
          custodyBeforeReport: liveCustody,
        });
        if (approvalValidationErr) {
          return { success: false, error: approvalValidationErr };
        }

        // Normalize marketing_expenses dynamically across ALL active systems before insert
        const { data: activeSysRows } = await supabaseAdmin
          .from("marketing_systems")
          .select("id")
          .eq("is_active", true)
          .order("order_index", { ascending: true })
          .order("created_at", { ascending: true });
        const activeSysIds = (activeSysRows || []).map((s: any) => s.id).filter(Boolean);
        const normalizedPastMarketing = buildFullMarketingExpensesMap(
          activeSysIds,
          resolvedChanges.marketing_expenses,
          {
            marketing1: Number(resolvedChanges.marketing_1) || 0,
            marketing2: Number(resolvedChanges.marketing_2) || 0,
            marketing3: Number(resolvedChanges.marketing_3) || 0,
          }
        );

        // Insert new record into daily_expenses
        const { data: insertedExpense, error: insertExpenseError } = await supabaseAdmin
          .from("daily_expenses")
          .insert({
            agent_id: editReq.agent_id,
            expense_date: targetDate,
            total_amount: Number(resolvedChanges.total_amount) || 0,
            marketing_expenses: normalizedPastMarketing,
            marketing_1:
              Number(resolvedChanges.marketing_1 ?? normalizedPastMarketing["11111111-1111-1111-1111-111111111111"]) || 0,
            marketing_2:
              Number(resolvedChanges.marketing_2 ?? normalizedPastMarketing["22222222-2222-2222-2222-222222222222"]) || 0,
            marketing_3:
              Number(resolvedChanges.marketing_3 ?? normalizedPastMarketing["33333333-3333-3333-3333-333333333333"]) || 0,
            personal_expense: Number(resolvedChanges.personal_expense) || 0,
            total_cash: Number(resolvedChanges.total_cash) || 0,
          })
          .select("id")
          .single();

        if (insertExpenseError || !insertedExpense) {
          console.error("Error inserting approved past daily expense:", insertExpenseError);
          return { success: false, error: `فشل إضافة التقرير المالي: ${insertExpenseError?.message || ""}` };
        }

        createdExpenseId = insertedExpense.id;

        // Insert transfers if present
        if (resolvedChanges.transfers && resolvedChanges.transfers.length > 0) {
          const transfersToInsert = resolvedChanges.transfers.map((t: any) => ({
            expense_id: createdExpenseId,
            from_agent_id: editReq.agent_id,
            to_agent_id: t.to_agent_id,
            amount: Number(t.amount) || 0,
            created_at: `${targetDate}T12:00:00Z`,
          }));

          const { error: insertTransfersError } = await supabaseAdmin
            .from("expense_transfers")
            .insert(transfersToInsert);

          if (insertTransfersError) {
            console.error("Error inserting transfers for past daily expense, rolling back:", insertTransfersError);
            await supabaseAdmin.from("daily_expenses").delete().eq("id", createdExpenseId);
            return { success: false, error: `فشل تسجيل تحويلات العهدة: ${insertTransfersError.message}` };
          }

          // Notify receiving colleagues of custody transfers
          try {
            const { data: senderProfile } = await supabaseAdmin
              .from("profiles")
              .select("full_name")
              .eq("id", editReq.agent_id)
              .single();

            const senderName = senderProfile?.full_name || "زميلك";
            for (const t of resolvedChanges.transfers) {
              if (t.to_agent_id && Number(t.amount) > 0) {
                const title = "تحويل عهدة وارد جديد";
                const message = `قام الموظف (${senderName}) بتحويل مبلغ (${Number(t.amount).toLocaleString("en-US")} ج.م) إلى حساب العهدة الخاص بك (تقرير يوم ${targetDate}).`;
                await createNotification(t.to_agent_id, title, message);
              }
            }
          } catch (notifErr) {
            console.error("Error sending custody transfer notifications on past expense approval:", notifErr);
          }
        }
      }

      // Update status (and link expense_id if approved) in edit_expense_requests
      const updatePayload: any = {
        status,
        reviewed_by: user.id,
        reviewed_at: new Date().toISOString(),
      };
      if (createdExpenseId) {
        updatePayload.expense_id = createdExpenseId;
      }

      const { error: updateRequestError } = await supabaseAdmin
        .from("edit_expense_requests")
        .update(updatePayload)
        .eq("id", requestId);

      if (updateRequestError) {
        console.error("Error updating past expense request status:", updateRequestError);
        return { success: false, error: `فشل تحديث حالة الطلب: ${updateRequestError.message}` };
      }

      // Send notification to the agent
      try {
        const title = status === "approved" ? "تم اعتماد إضافة المصاريف السابقة" : "تم رفض طلب المصاريف السابقة";
        const message =
          status === "approved"
            ? `تمت الموافقة على طلب إغلاق المصاريف الخاص بك لتاريخ ${targetDate} وإضافته بنجاح في السجلات.`
            : `تم رفض طلب إضافة المصاريف بتاريخ سابق ليوم ${targetDate}.`;

        await createNotification(editReq.agent_id, title, message);
      } catch (notifErr) {
        console.error("Failed to send past expense review notification to agent:", notifErr);
      }

      revalidatePath("/dashboard/management/edit-requests");
      revalidatePath("/dashboard/management/history");
      revalidatePath("/dashboard/operations");
      revalidatePath("/dashboard/logs");
      revalidatePath("/dashboard");

      return { success: true };
    }

    // 3-B. Standard Edit Expense Request (modifying an existing daily_expenses record)
    if (!resolvedExpenseId) {
      return { success: false, error: "معرف التقرير الأصلي غير موجود." };
    }

    if (status === "approved") {
      if (!resolvedChanges) {
        return { success: false, error: "التغييرات المقترحة فارغة." };
      }

      // Re-validate live custody & active recipients (adding back this report's own prior expenses & transfers)
      const [{ data: origExpense, error: origExpErr }, { data: origTransfers }, liveCustody] =
        await Promise.all([
          supabaseAdmin.from("daily_expenses").select("*").eq("id", resolvedExpenseId).single(),
          supabaseAdmin.from("expense_transfers").select("amount").eq("expense_id", resolvedExpenseId),
          getAgentCurrentCustody(editReq.agent_id),
        ]);

      if (origExpErr || !origExpense) {
        return { success: false, error: "لم يتم العثور على التقرير المالي الأصلي." };
      }

      const origSpent =
        (Number(origExpense.personal_expense) || 0) +
        sumMarketingFromChanges(
          origExpense.marketing_expenses,
          origExpense.marketing_1,
          origExpense.marketing_2,
          origExpense.marketing_3
        ) +
        (origTransfers || []).reduce((s: number, t: any) => s + (Number(t.amount) || 0), 0);

      const approvalValidationErr = await validateExpenseApprovalOnCommit({
        agentId: editReq.agent_id,
        resolvedChanges,
        custodyBeforeReport: liveCustody + origSpent,
      });
      if (approvalValidationErr) {
        return { success: false, error: approvalValidationErr };
      }

      // Step A: Normalize marketing_expenses dynamically across ALL active systems, then update daily_expenses
      const { data: activeSysRows } = await supabaseAdmin
        .from("marketing_systems")
        .select("id")
        .eq("is_active", true)
        .order("order_index", { ascending: true })
        .order("created_at", { ascending: true });
      const activeSysIds = (activeSysRows || []).map((s: any) => s.id).filter(Boolean);
      const normalizedUpdatedMarketing = buildFullMarketingExpensesMap(
        activeSysIds,
        resolvedChanges.marketing_expenses,
        {
          marketing1: Number(resolvedChanges.marketing_1) || 0,
          marketing2: Number(resolvedChanges.marketing_2) || 0,
          marketing3: Number(resolvedChanges.marketing_3) || 0,
        }
      );

      const { error: updateExpenseError } = await supabaseAdmin
        .from("daily_expenses")
        .update({
          total_amount: Number(resolvedChanges.total_amount),
          marketing_expenses: normalizedUpdatedMarketing,
          marketing_1:
            Number(resolvedChanges.marketing_1 ?? normalizedUpdatedMarketing["11111111-1111-1111-1111-111111111111"]) || 0,
          marketing_2:
            Number(resolvedChanges.marketing_2 ?? normalizedUpdatedMarketing["22222222-2222-2222-2222-222222222222"]) || 0,
          marketing_3:
            Number(resolvedChanges.marketing_3 ?? normalizedUpdatedMarketing["33333333-3333-3333-3333-333333333333"]) || 0,
          personal_expense: Number(resolvedChanges.personal_expense) || 0,
          total_cash: Number(resolvedChanges.total_cash) || 0,
        })
        .eq("id", resolvedExpenseId);

      if (updateExpenseError) {
        console.error("Error updating base daily_expenses record:", updateExpenseError);
        return { success: false, error: `فشل تحديث التقرير المالي الأصلي: ${updateExpenseError.message}` };
      }

      // Step B: Replace transfers inside expense_transfers
      // Delete all existing transfers for the expense
      const { error: deleteTransfersError } = await supabaseAdmin
        .from("expense_transfers")
        .delete()
        .eq("expense_id", resolvedExpenseId);

      if (deleteTransfersError) {
        console.error("Error deleting old transfers for commit:", deleteTransfersError);
        return { success: false, error: `فشل مسح تحويلات العهدة القديمة.` };
      }

      // Insert new transfers if they exist in requested changes
      if (resolvedChanges.transfers && resolvedChanges.transfers.length > 0) {
        // Transfers belong to the expense day, not the approval day
        const { data: expenseDateRow } = await supabaseAdmin
          .from("daily_expenses")
          .select("expense_date")
          .eq("id", resolvedExpenseId)
          .single();
        const transferCreatedAt = expenseDateRow?.expense_date
          ? `${expenseDateRow.expense_date}T12:00:00Z`
          : undefined;

        const transfersToInsert = resolvedChanges.transfers.map((t: any) => ({
          expense_id: resolvedExpenseId,
          from_agent_id: editReq.agent_id,
          to_agent_id: t.to_agent_id,
          amount: Number(t.amount) || 0,
          ...(transferCreatedAt ? { created_at: transferCreatedAt } : {}),
        }));

        const { error: insertTransfersError } = await supabaseAdmin
          .from("expense_transfers")
          .insert(transfersToInsert);

        if (insertTransfersError) {
          console.error("Error inserting updated transfers for commit:", insertTransfersError);
          return { success: false, error: `فشل إدراج تحويلات العهدة الجديدة: ${insertTransfersError.message}` };
        }
      }
    }

    // 4. Update status in edit_expense_requests
    const { error: updateRequestError } = await supabaseAdmin
      .from("edit_expense_requests")
      .update({
        status,
        reviewed_by: user.id,
        reviewed_at: new Date().toISOString(),
      })
      .eq("id", requestId);

    if (updateRequestError) {
      console.error("Error updating edit_expense_requests row status:", updateRequestError);
      return { success: false, error: `فشل تحديث حالة الطلب: ${updateRequestError.message}` };
    }

    // 5. Send real-time notification to the agent
    try {
      const { data: originalExpense } = await supabaseAdmin
        .from("daily_expenses")
        .select("expense_date")
        .eq("id", resolvedExpenseId)
        .single();

      const expenseDate = originalExpense?.expense_date || "";
      const title = status === "approved" ? "تم قبول طلب التعديل" : "تم رفض طلب التعديل";
      const message = status === "approved"
        ? `تمت الموافقة على طلب تعديل المصاريف الخاص بك لتقرير يوم ${expenseDate}`
        : `تم رفض طلب تعديل المصاريف الخاص بك لتقرير يوم ${expenseDate}`;

      await createNotification(editReq.agent_id, title, message);
    } catch (notifErr) {
      console.error("Failed to send edit review notification to agent:", notifErr);
    }

    revalidatePath("/dashboard/management/edit-requests");
    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/logs");

    return { success: true };
  } catch (err: any) {
    console.error("reviewEditRequest error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Get a single edit request details
 */
export async function getSingleEditRequest(requestId: string) {
  try {
    const viewer = await getAuthenticatedViewer();
    if (!viewer) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    const { data: req, error: reqError } = await supabaseAdmin
      .from("edit_expense_requests")
      .select(`
        *,
        agent:profiles!edit_expense_requests_agent_id_fkey(full_name),
        expense:daily_expenses(*)
      `)
      .eq("id", requestId)
      .single();

    if (reqError || !req) {
      console.error("Error fetching single edit request:", reqError);
      return { success: false, error: "فشل العثور على طلب التعديل." };
    }

    const isReviewer = viewer.role === "admin" || viewer.role === "senioragent";
    if (!isReviewer && req.agent_id !== viewer.id) {
      return { success: false, error: "غير مصرح لك بعرض هذا الطلب." };
    }

    let transfers: any[] = [];
    if (req.expense_id) {
      const { data: tData, error: transfersError } = await supabaseAdmin
        .from("expense_transfers")
        .select(`
          id,
          amount,
          to_agent_id,
          to_agent:profiles!expense_transfers_to_agent_id_fkey(full_name)
        `)
        .eq("expense_id", req.expense_id);

      if (transfersError) {
        console.warn(`Error fetching transfers for expense ${req.expense_id}:`, transfersError);
      }
      transfers = tData || [];
    }

    const requestData: EditExpenseRequestData = {
      ...req,
      original_transfers: transfers,
    };

    return {
      success: true,
      request: requestData,
    };
  } catch (err: any) {
    console.error("getSingleEditRequest error:", err);
    return { success: false, error: "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Get all operations history for administrative and senior agent auditing
 */
export async function getManagementHistory() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    // 1. Fetch user role to verify allowed roles
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("role, id")
      .eq("id", user.id)
      .single();

    if (profileError || !profile || (profile.role !== "admin" && profile.role !== "senioragent")) {
      return { success: false, error: "غير مصرح لك بدخول هذه الصفحة." };
    }

    // 2. Fetch Fund Requests (all agents)
    const { data: fundRequests, error: fundError } = await supabaseAdmin
      .from("fund_requests")
      .select(`
        *,
        agent:profiles!fund_requests_agent_id_fkey(id, full_name),
        wallet:wallets(phone_number),
        reviewer:profiles!fund_requests_approved_by_fkey(full_name)
      `)
      .order("created_at", { ascending: false });

    if (fundError) {
      console.error("getManagementHistory fund_requests error:", fundError);
    }

    // 3. Fetch Daily Expenses (all agents)
    const { data: dailyExpenses, error: expenseError } = await supabaseAdmin
      .from("daily_expenses")
      .select(`
        *,
        agent:profiles(id, full_name)
      `)
      .order("expense_date", { ascending: false });

    if (expenseError) {
      console.error("getManagementHistory daily_expenses error:", expenseError);
    }

    // 4. Fetch Edit Requests (all agents)
    const { data: editRequests, error: editError } = await supabaseAdmin
      .from("edit_expense_requests")
      .select(`
        *,
        agent:profiles!edit_expense_requests_agent_id_fkey(id, full_name),
        expense:daily_expenses(*),
        reviewer:profiles!edit_expense_requests_reviewed_by_fkey(full_name)
      `)
      .order("created_at", { ascending: false });

    if (editError) {
      console.error("getManagementHistory edit_expense_requests error:", editError?.message || editError?.details || editError);
    }

    // 5. Fetch active employees (agents and senior agents)
    const { data: employees, error: empError } = await supabaseAdmin
      .from("profiles")
      .select("id, full_name, role")
      .in("role", ["agent", "senioragent"])
      .eq("is_active", true)
      .order("full_name", { ascending: true });

    if (empError) {
      console.error("getManagementHistory employees error:", empError);
    }

    return {
      success: true,
      currentUserRole: profile.role,
      currentUserId: profile.id,
      fundRequests: fundRequests || [],
      dailyExpenses: dailyExpenses || [],
      editRequests: editRequests || [],
      employees: employees || [],
    };
  } catch (err: any) {
    console.error("getManagementHistory error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

// Helper to convert Cairo local date bounds into UTC ISO strings for approved_at
function getCairoUtcRange(startDate?: string, endDate?: string) {
  let startUtc: string | undefined = undefined;
  let endUtc: string | undefined = undefined;

  function getOffset(dateStr: string) {
    try {
      const tempDate = new Date(`${dateStr}T12:00:00Z`);
      const tzString = new Intl.DateTimeFormat("en-US", {
        timeZone: "Africa/Cairo",
        timeZoneName: "shortOffset",
      }).format(tempDate);
      const match = tzString.match(/GMT([+-]\d+)/);
      const offsetHours = match ? parseInt(match[1], 10) : 2;
      const sign = offsetHours >= 0 ? "+" : "-";
      const pad = String(Math.abs(offsetHours)).padStart(2, "0");
      return `${sign}${pad}:00`;
    } catch {
      return "+02:00";
    }
  }

  if (startDate) {
    const tz = getOffset(startDate);
    startUtc = new Date(`${startDate}T00:00:00.000${tz}`).toISOString();
  }
  if (endDate) {
    const tz = getOffset(endDate);
    endUtc = new Date(`${endDate}T23:59:59.999${tz}`).toISOString();
  }

  return { startUtc, endUtc };
}

/**
 * Action: Get fund requests for management with filters and pagination
 */
export async function getAdminFundRequestsPaginated(params: {
  page: number;
  limit: number;
  startDate?: string;
  endDate?: string;
  actionStartDate?: string;
  actionEndDate?: string;
  status?: string;
  agentIds?: string[];
  walletPhoneNumbers?: string[];
}) {
  try {
    const user = await getCurrentUser();
    if (!user) return { success: false, error: "غير مصرح بالعملية" };

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (!profile || (profile.role !== "admin" && profile.role !== "senioragent" && profile.role !== "accountant")) {
      return { success: false, error: "غير مصرح بالعملية" };
    }

    let query = supabaseAdmin
      .from("fund_requests")
      .select(`
        *,
        agent:profiles!fund_requests_agent_id_fkey(id, full_name),
        wallet:wallets(phone_number),
        reviewer:profiles!fund_requests_approved_by_fkey(full_name)
      `, { count: "exact" });

    // 1. Filter by manual transaction date ("التاريخ" - request_date)
    if (params.startDate) {
      query = query.gte("request_date", params.startDate);
    }
    if (params.endDate) {
      query = query.lte("request_date", params.endDate);
    }

    // 2. Filter by action timestamp ("توقيت الإجراء" - approved_at)
    if (params.actionStartDate || params.actionEndDate) {
      const { startUtc, endUtc } = getCairoUtcRange(params.actionStartDate, params.actionEndDate);
      if (startUtc) query = query.gte("approved_at", startUtc);
      if (endUtc) query = query.lte("approved_at", endUtc);
    }

    if (params.status && params.status !== "all") {
      query = query.eq("status", params.status);
    }
    if (params.agentIds && params.agentIds.length > 0) {
      query = query.in("agent_id", params.agentIds);
    }

    const orderCol = (params.actionStartDate || params.actionEndDate) ? "approved_at" : "created_at";

    const hasPhoneFilter = Boolean(params.walletPhoneNumbers && params.walletPhoneNumbers.length > 0);
    const actionBounds =
      params.actionStartDate || params.actionEndDate
        ? getCairoUtcRange(params.actionStartDate, params.actionEndDate)
        : { startUtc: undefined, endUtc: undefined };

    let filteredData: any[] = [];
    let finalCount = 0;

    if (hasPhoneFilter) {
      const allRows = await fetchAllRows<any>(
        "fund_requests",
        `
          *,
          agent:profiles!fund_requests_agent_id_fkey(id, full_name),
          wallet:wallets(phone_number),
          reviewer:profiles!fund_requests_approved_by_fkey(full_name)
        `,
        (q) => {
          let fq = q;
          if (params.startDate) fq = fq.gte("request_date", params.startDate);
          if (params.endDate) fq = fq.lte("request_date", params.endDate);
          if (actionBounds.startUtc) fq = fq.gte("approved_at", actionBounds.startUtc);
          if (actionBounds.endUtc) fq = fq.lte("approved_at", actionBounds.endUtc);
          if (params.status && params.status !== "all") fq = fq.eq("status", params.status);
          if (params.agentIds && params.agentIds.length > 0) fq = fq.in("agent_id", params.agentIds);
          return fq.order(orderCol, { ascending: false, nullsFirst: false });
        }
      );
      const matched = (allRows || []).filter((req: any) =>
        fundRequestMatchesWalletPhones(req, params.walletPhoneNumbers!)
      );
      finalCount = matched.length;
      const start = (params.page - 1) * params.limit;
      filteredData = matched.slice(start, start + params.limit);
    } else {
      const { data, count, error } = await query
        .order(orderCol, { ascending: false, nullsFirst: false })
        .range((params.page - 1) * params.limit, params.page * params.limit - 1);

      if (error) throw error;
      filteredData = data || [];
      finalCount = count || 0;
    }

    // If filtered status is explicitly non-approved, return 0 for approved transfers summary
    if (params.status && params.status !== "all" && params.status !== "approved") {
      return {
        success: true,
        data: filteredData,
        totalCount: finalCount,
        summary: { totalTransferred: 0, approvedCount: 0, recipients: [] },
      };
    }

    // Primary path: ultra-fast server-side Postgres RPC (`get_fund_requests_summary`) — 0 rows downloaded
    const { data: rpcSummary, error: rpcSummaryErr } = await supabaseAdmin.rpc(
      "get_fund_requests_summary",
      {
        p_start_date: params.startDate || null,
        p_end_date: params.endDate || null,
        p_action_start_utc: actionBounds.startUtc || null,
        p_action_end_utc: actionBounds.endUtc || null,
        p_agent_ids: params.agentIds && params.agentIds.length > 0 ? params.agentIds : null,
        p_wallet_phones: hasPhoneFilter ? params.walletPhoneNumbers! : null,
      }
    );

    if (!rpcSummaryErr && rpcSummary && typeof rpcSummary === "object") {
      return {
        success: true,
        data: filteredData,
        totalCount: finalCount,
        summary: {
          totalTransferred: Number(rpcSummary.totalTransferred) || 0,
          approvedCount: Number(rpcSummary.approvedCount) || 0,
          recipients: Array.isArray(rpcSummary.recipients) ? rpcSummary.recipients : [],
        },
      };
    }

    // Fallback path (when RPC has not been applied in Supabase SQL Editor yet): `fetchAllRows` with zero 1,000-row cutoff
    const rawSummaryRows = await fetchAllRows<any>(
      "fund_requests",
      `
        amount_approved,
        agent_id,
        is_multi_wallet,
        multi_wallet_data,
        wallet:wallets(phone_number),
        agent:profiles!fund_requests_agent_id_fkey(full_name)
      `,
      (q) => {
        let sq = q.eq("status", "approved");
        if (params.startDate) sq = sq.gte("request_date", params.startDate);
        if (params.endDate) sq = sq.lte("request_date", params.endDate);
        if (actionBounds.startUtc) sq = sq.gte("approved_at", actionBounds.startUtc);
        if (actionBounds.endUtc) sq = sq.lte("approved_at", actionBounds.endUtc);
        if (params.agentIds && params.agentIds.length > 0) sq = sq.in("agent_id", params.agentIds);
        return sq;
      }
    );

    const summaryRows = hasPhoneFilter
      ? (rawSummaryRows || []).filter((item: any) =>
          fundRequestMatchesWalletPhones(item, params.walletPhoneNumbers!)
        )
      : rawSummaryRows || [];

    let totalTransferred = 0;
    const recipientsMap = new Map<string, { agentId: string; agentName: string; totalAmount: number; count: number }>();

    const phoneSet = hasPhoneFilter ? new Set(params.walletPhoneNumbers!) : null;
    summaryRows.forEach((item: any) => {
      let amt = Number(item.amount_approved) || 0;
      if (phoneSet && item.is_multi_wallet && Array.isArray(item.multi_wallet_data)) {
        const validItems = extractFundRequestWallets(item);
        if (validItems.length > 0) {
          amt = validItems
            .filter((w: any) => w.phone_number && phoneSet.has(w.phone_number))
            .reduce((sum: number, w: any) => sum + (Number(w.amount_approved) || 0), 0);
        }
      }
      totalTransferred += amt;
      const agentId = item.agent_id;
      const agentName = item.agent?.full_name || "موظف";
      const existing = recipientsMap.get(agentId);
      if (existing) {
        existing.totalAmount += amt;
        existing.count += 1;
      } else {
        recipientsMap.set(agentId, {
          agentId,
          agentName,
          totalAmount: amt,
          count: 1,
        });
      }
    });

    const recipients = Array.from(recipientsMap.values()).sort((a, b) => b.totalAmount - a.totalAmount);

    return {
      success: true,
      data: filteredData,
      totalCount: finalCount,
      summary: {
        totalTransferred,
        approvedCount: summaryRows.length,
        recipients,
      },
    };
  } catch (err: any) {
    console.error("getAdminFundRequestsPaginated error:", err);
    return {
      success: false,
      error: err.message,
      data: [],
      totalCount: 0,
      summary: { totalTransferred: 0, approvedCount: 0, recipients: [] },
    };
  }
}

export interface FundDayStat {
  date: string;
  dayLabel: "today" | "yesterday" | "dayBefore";
  dayName: string;
  formattedDate: string;
  totalTransferred: number;
  totalOperations: number;
  approvedCount: number;
  pendingCount: number;
  rejectedCount: number;
}

/**
 * Action: Get high-level stats for the rolling last 3 days for fund requests
 */
export async function getFundRequestsLast3DaysStats(): Promise<{
  success: boolean;
  error?: string;
  stats: FundDayStat[];
}> {
  try {
    const viewer = await getAuthenticatedViewer();
    if (
      !viewer ||
      (viewer.role !== "admin" && viewer.role !== "senioragent" && viewer.role !== "accountant")
    ) {
      return { success: false, error: "غير مصرح بالعملية", stats: [] };
    }

    // Function to calculate Egypt date string YYYY-MM-DD for N days ago
    const getEgyptDateStr = (daysAgo: number) => {
      const d = new Date();
      d.setDate(d.getDate() - daysAgo);
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Africa/Cairo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(d).split("-");
      return `${parts[0]}-${parts[1]}-${parts[2]}`;
    };

    const days: Array<{ date: string; label: "today" | "yesterday" | "dayBefore" }> = [
      { date: getEgyptDateStr(0), label: "today" },
      { date: getEgyptDateStr(1), label: "yesterday" },
      { date: getEgyptDateStr(2), label: "dayBefore" },
    ];

    const dateList = days.map((d) => d.date);

    const { data, error } = await supabaseAdmin
      .from("fund_requests")
      .select("id, request_date, status, amount_approved")
      .in("request_date", dateList);

    if (error) {
      console.error("getFundRequestsLast3DaysStats query error:", error);
      return { success: false, error: error.message, stats: [] };
    }

    const formatArabicDate = (dateStr: string) => {
      try {
        const d = new Date(`${dateStr}T12:00:00+03:00`);
        const dayName = new Intl.DateTimeFormat("ar-EG-u-nu-latn", {
          timeZone: "Africa/Cairo",
          weekday: "long",
        }).format(d);
        const fullDate = new Intl.DateTimeFormat("ar-EG-u-nu-latn", {
          timeZone: "Africa/Cairo",
          day: "numeric",
          month: "long",
          year: "numeric",
        }).format(d);
        return { dayName, formattedDate: `${dayName}، ${fullDate}` };
      } catch {
        return { dayName: dateStr, formattedDate: dateStr };
      }
    };

    const stats: FundDayStat[] = days.map(({ date, label }) => {
      const matching = (data || []).filter((r: any) => r.request_date === date);
      const approved = matching.filter((r: any) => r.status === "approved");
      const pending = matching.filter((r: any) => r.status === "pending");
      const rejected = matching.filter((r: any) => r.status === "rejected");
      const totalTransferred = approved.reduce(
        (sum: number, r: any) => sum + (Number(r.amount_approved) || 0),
        0
      );

      const { dayName, formattedDate } = formatArabicDate(date);

      return {
        date,
        dayLabel: label,
        dayName,
        formattedDate,
        totalTransferred,
        totalOperations: matching.length,
        approvedCount: approved.length,
        pendingCount: pending.length,
        rejectedCount: rejected.length,
      };
    });

    return { success: true, stats };
  } catch (err: any) {
    console.error("getFundRequestsLast3DaysStats error:", err);
    return { success: false, error: err.message, stats: [] };
  }
}

/**
 * Action: Get daily expenses for management with filters and pagination
 */
export async function getAdminDailyExpensesPaginated(params: {
  page: number;
  limit: number;
  startDate?: string;
  endDate?: string;
  agentIds?: string[];
}) {
  try {
    const user = await getCurrentUser();
    if (!user) return { success: false, error: "غير مصرح بالعملية" };

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (!profile || (profile.role !== "admin" && profile.role !== "senioragent" && profile.role !== "accountant")) {
      return { success: false, error: "غير مصرح بالعملية" };
    }

    let query = supabaseAdmin
      .from("daily_expenses")
      .select(`
        *,
        agent:profiles(id, full_name)
      `, { count: "exact" });

    if (params.startDate) {
      query = query.gte("expense_date", params.startDate);
    }
    if (params.endDate) {
      query = query.lte("expense_date", params.endDate);
    }
    if (params.agentIds && params.agentIds.length > 0) {
      query = query.in("agent_id", params.agentIds);
    }

    const { data, count, error } = await query
      .order("expense_date", { ascending: false })
      .range((params.page - 1) * params.limit, params.page * params.limit - 1);

    if (error) throw error;

    const formattedData = (data || []).map((exp: any) => ({
      id: exp.id,
      expense_date: exp.expense_date,
      total_amount: exp.total_amount,
      marketing_expenses: exp.marketing_expenses || {},
      marketing_1: exp.marketing_1,
      marketing_2: exp.marketing_2,
      marketing_3: exp.marketing_3,
      personal_expense: exp.personal_expense,
      total_cash: exp.total_cash,
      wallets_balances: exp.wallets_balances,
      agent: exp.agent,
    }));

    return { success: true, data: formattedData, totalCount: count || 0 };
  } catch (err: any) {
    console.error("getAdminDailyExpensesPaginated error:", err);
    return { success: false, error: err.message, data: [], totalCount: 0 };
  }
}

/**
 * Action: Get edit expense requests for management with filters and pagination
 */
export async function getAdminEditRequestsPaginated(params: {
  page: number;
  limit: number;
  startDate?: string;
  endDate?: string;
  status?: string;
  agentIds?: string[];
}) {
  try {
    const user = await getCurrentUser();
    if (!user) return { success: false, error: "غير مصرح بالعملية" };

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (!profile || (profile.role !== "admin" && profile.role !== "senioragent" && profile.role !== "accountant")) {
      return { success: false, error: "غير مصرح بالعملية" };
    }

    let query = supabaseAdmin
      .from("edit_expense_requests")
      .select(`
        *,
        agent:profiles!edit_expense_requests_agent_id_fkey(id, full_name),
        expense:daily_expenses(*),
        reviewer:profiles!edit_expense_requests_reviewed_by_fkey(full_name)
      `, { count: "exact" });

    if (params.startDate) {
      query = query.gte("created_at", params.startDate);
    }
    if (params.endDate) {
      query = query.lte("created_at", params.endDate + "T23:59:59.999Z");
    }
    if (params.status && params.status !== "all") {
      query = query.eq("status", params.status);
    }
    if (params.agentIds && params.agentIds.length > 0) {
      query = query.in("agent_id", params.agentIds);
    }

    const { data, count, error } = await query
      .order("created_at", { ascending: false })
      .range((params.page - 1) * params.limit, params.page * params.limit - 1);

    if (error) throw error;

    return { success: true, data: data || [], totalCount: count || 0 };
  } catch (err: any) {
    console.error("getAdminEditRequestsPaginated error:", err?.message || err?.details || err);
    return { success: false, error: err?.message || "حدث خطأ أثناء جلب طلبات التعديل", data: [], totalCount: 0 };
  }
}

/**
 * Action: Get all wallets with balances for admin filters
 */
export async function getAdminWalletsWithBalances() {
  try {
    const viewer = await getAuthenticatedViewer();
    if (
      !viewer ||
      (viewer.role !== "admin" && viewer.role !== "senioragent" && viewer.role !== "accountant")
    ) {
      return { success: false, error: "غير مصرح بالعملية", wallets: [] };
    }

    const { data: wallets, error: walletsError } = await supabaseAdmin
      .from("wallets")
      .select("*, agent_profile:agent_id(full_name)")
      .eq("is_active", true);

    if (walletsError) throw walletsError;

    return { success: true, wallets: wallets || [] };
  } catch (err: any) {
    console.error("getAdminWalletsWithBalances error:", err);
    return { success: false, error: err.message, wallets: [] };
  }
}

/**
 * Action: Get dynamic custody & wallets report for admins and senior agents
 */
export async function getAgentsCustodyReport(params: {
  agentIds?: string[];
  startDate?: string;
  endDate?: string;
  role?: string;
  walletSearch?: string;
}) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return {
        success: false,
        error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً.",
        agents: [],
        summary: { totalCurrentCustody: 0, totalApprovedFundsInPeriod: 0, totalExpensesInPeriod: 0, totalWalletsCount: 0, activeWalletsCount: 0 }
      };
    }

    // 1. Verify user profile and role (admin or senioragent)
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (profileError || !profile || (profile.role !== "admin" && profile.role !== "senioragent")) {
      return {
        success: false,
        error: "غير مصرح لك بدخول هذه الصفحة.",
        agents: [],
        summary: { totalCurrentCustody: 0, totalApprovedFundsInPeriod: 0, totalExpensesInPeriod: 0, totalWalletsCount: 0, activeWalletsCount: 0 }
      };
    }

    // 2. Fetch profiles of matched agents/senior agents
    let profilesQuery = supabaseAdmin
      .from("profiles")
      .select("id, full_name, role, is_active")
      .in("role", ["agent", "senioragent"]);

    if (params.role && params.role !== "all") {
      profilesQuery = profilesQuery.eq("role", params.role);
    }
    if (params.agentIds && params.agentIds.length > 0) {
      profilesQuery = profilesQuery.in("id", params.agentIds);
    }

    const { data: profiles, error: profilesErr } = await profilesQuery.order("full_name");
    if (profilesErr) throw profilesErr;

    if (!profiles || profiles.length === 0) {
      return {
        success: true,
        agents: [],
        summary: { totalCurrentCustody: 0, totalApprovedFundsInPeriod: 0, totalExpensesInPeriod: 0, totalWalletsCount: 0, activeWalletsCount: 0 }
      };
    }

    const profileIds = profiles.map((p) => p.id);

    // Determine current month bounds for wallet monthly balance calculation
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
    });
    const parts = formatter.formatToParts(new Date());
    const currYear = parts.find((p) => p.type === "year")?.value;
    const currMonth = parts.find((p) => p.type === "month")?.value;
    const startOfMonth = `${currYear}-${currMonth}-01`;
    const lastDay = new Date(Number(currYear), Number(currMonth), 0).getDate();
    const endOfMonth = `${currYear}-${currMonth}-${String(lastDay).padStart(2, "0")}`;

    // Parallel fetch: wallets, fundRequestsAll, expensesAll, transfersAll with zero 1000-row cutoff
    let walletsQuery = supabaseAdmin
      .from("wallets")
      .select("id, phone_number, start_of_month_balance, agent_id, is_active");
    if (params.walletSearch) {
      walletsQuery = walletsQuery.ilike("phone_number", `%${params.walletSearch}%`);
    }

    const [walletsRes, matchedRequests, matchedExpenses, matchedTransfers] = await Promise.all([
      walletsQuery.in("agent_id", profileIds),
      fetchAllRows(
        "fund_requests",
        "agent_id, wallet_id, status, amount_requested, amount_approved, request_date, is_multi_wallet, multi_wallet_data",
        (q) => q.in("agent_id", profileIds)
      ),
      fetchAllRows(
        "daily_expenses",
        "agent_id, total_amount, marketing_expenses, marketing_1, marketing_2, marketing_3, personal_expense, expense_date",
        (q) => q.in("agent_id", profileIds)
      ),
      fetchAllRows(
        "expense_transfers",
        "from_agent_id, to_agent_id, amount"
      ),
    ]);

    const matchedWallets = walletsRes.data || [];

    // 7. Calculate in-memory summaries per agent
    const agentsList: any[] = [];
    let totalCurrentCustody = 0;
    let totalApprovedFundsInPeriod = 0;
    let totalExpensesInPeriod = 0;
    let totalWalletsCount = 0;
    let activeWalletsCount = 0;

    for (const p of profiles) {
      // Find wallets matching the agent (and optionally matching the phone number search)
      const agentWallets = matchedWallets.filter((w) => w.agent_id === p.id);

      // If search filter is active and agent has no matching wallets, skip agent
      if (params.walletSearch && agentWallets.length === 0) {
        continue;
      }

      // Calculations all-time sums
      const approvedFundsSum = matchedRequests
        .filter((r) => r.agent_id === p.id && r.status === "approved")
        .reduce((sum, r) => sum + (Number(r.amount_approved) || 0), 0);

      const pendingFundsSum = matchedRequests
        .filter((r) => r.agent_id === p.id && r.status === "pending")
        .reduce((sum, r) => sum + (Number(r.amount_requested) || 0), 0);

      // Pure expenses (personal + all marketing systems)
      const pureExpensesSum = matchedExpenses
        .filter((e) => e.agent_id === p.id)
        .reduce((sum, e: any) => {
          const pers = Number(e.personal_expense) || 0;
          let mSum = 0;
          if (e.marketing_expenses && Object.keys(e.marketing_expenses).length > 0) {
            mSum = Object.values(e.marketing_expenses).reduce((a: number, b: any) => a + (Number(b) || 0), 0);
          } else {
            mSum = (Number(e.marketing_1) || 0) + (Number(e.marketing_2) || 0) + (Number(e.marketing_3) || 0);
          }
          return sum + pers + mSum;
        }, 0);

      const sentTransfersSum = matchedTransfers
        .filter((t) => t.from_agent_id === p.id)
        .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);

      const receivedTransfersSum = matchedTransfers
        .filter((t) => t.to_agent_id === p.id)
        .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);

      // Current custody = (Approved Funds + Received Transfers) - (Pure Expenses + Sent Transfers)
      const custodyCurrent = (approvedFundsSum + receivedTransfersSum) - (pureExpensesSum + sentTransfersSum);

      // Period sums
      const approvedFundsPeriod = matchedRequests
        .filter((r) => r.agent_id === p.id && r.status === "approved" && (!params.startDate || r.request_date >= params.startDate) && (!params.endDate || r.request_date <= params.endDate))
        .reduce((sum, r) => sum + (Number(r.amount_approved) || 0), 0);

      const expensesPeriod = matchedExpenses
        .filter((e) => e.agent_id === p.id && (!params.startDate || e.expense_date >= params.startDate) && (!params.endDate || e.expense_date <= params.endDate))
        .reduce((sum, e: any) => {
          const pers = Number(e.personal_expense) || 0;
          let mSum = 0;
          if (e.marketing_expenses && Object.keys(e.marketing_expenses).length > 0) {
            mSum = Object.values(e.marketing_expenses).reduce((a: number, b: any) => a + (Number(b) || 0), 0);
          } else {
            mSum = (Number(e.marketing_1) || 0) + (Number(e.marketing_2) || 0) + (Number(e.marketing_3) || 0);
          }
          return sum + pers + mSum;
        }, 0);

      // Map wallets with current calculated monthly balances (handles both single & multi-wallet requests)
      const agentApprovedReqs = matchedRequests.filter(
        (r) => r.agent_id === p.id && r.status === "approved"
      );
      const walletsData = agentWallets.map((w) => {
        const approvedCurrentMonth = agentApprovedReqs
          .filter((r) => r.request_date >= startOfMonth && r.request_date <= endOfMonth)
          .reduce((sum, r) => sum + getApprovedAmountForWallet(r, w.id), 0);

        const approvedFundsPeriodWallet = agentApprovedReqs
          .filter(
            (r) =>
              (!params.startDate || r.request_date >= params.startDate) &&
              (!params.endDate || r.request_date <= params.endDate)
          )
          .reduce((sum, r) => sum + getApprovedAmountForWallet(r, w.id), 0);

        totalWalletsCount++;
        if (w.is_active) activeWalletsCount++;

        return {
          id: w.id,
          phone_number: w.phone_number,
          start_of_month_balance: Number(w.start_of_month_balance) || 0,
          is_active: w.is_active,
          calculatedBalance: (Number(w.start_of_month_balance) || 0) + approvedCurrentMonth,
          approvedFundsInPeriod: approvedFundsPeriodWallet,
        };
      });

      totalCurrentCustody += custodyCurrent;
      totalApprovedFundsInPeriod += approvedFundsPeriod;
      totalExpensesInPeriod += expensesPeriod;

      agentsList.push({
        id: p.id,
        full_name: p.full_name,
        role: p.role,
        is_active: p.is_active,
        wallets: walletsData,
        allTimeApprovedFunds: approvedFundsSum,
        allTimePendingFunds: pendingFundsSum,
        allTimeExpenses: pureExpensesSum,
        allTimeTransfersSent: sentTransfersSum,
        allTimeTransfersReceived: receivedTransfersSum,
        currentCustody: custodyCurrent,
        approvedFundsInPeriod: approvedFundsPeriod,
        expensesInPeriod: expensesPeriod,
      });
    }

    return {
      success: true,
      agents: agentsList,
      summary: {
        totalCurrentCustody,
        totalApprovedFundsInPeriod,
        totalExpensesInPeriod,
        totalWalletsCount,
        activeWalletsCount,
      },
    };
  } catch (err: any) {
    console.error("getAgentsCustodyReport error:", err);
    return {
      success: false,
      error: err.message,
      agents: [],
      summary: { totalCurrentCustody: 0, totalApprovedFundsInPeriod: 0, totalExpensesInPeriod: 0, totalWalletsCount: 0, activeWalletsCount: 0 },
    };
  }
}

/**
 * Action: Get custody transfers for admin & senior agents with filters & pagination
 */
export async function getAdminCustodyTransfersPaginated(params: {
  page: number;
  limit: number;
  startDate?: string;
  endDate?: string;
  agentId?: string; // Filter by sender or receiver agent
}) {
  try {
    const viewer = await getAuthenticatedViewer();
    if (
      !viewer ||
      (viewer.role !== "admin" && viewer.role !== "senioragent" && viewer.role !== "accountant")
    ) {
      return { success: false, error: "غير مصرح بالعملية", data: [], totalCount: 0 };
    }

    let query = supabaseAdmin
      .from("expense_transfers")
      .select("*", { count: "exact" });

    if (params.agentId && params.agentId !== "all") {
      query = query.or(`from_agent_id.eq.${params.agentId},to_agent_id.eq.${params.agentId}`);
    }

    if (params.startDate) {
      query = query.gte("created_at", `${params.startDate}T00:00:00`);
    }
    if (params.endDate) {
      query = query.lte("created_at", `${params.endDate}T23:59:59`);
    }

    const { data: rawTransfers, count, error } = await query
      .order("created_at", { ascending: false })
      .range((params.page - 1) * params.limit, params.page * params.limit - 1);

    if (error) {
      console.error("getAdminCustodyTransfersPaginated error:", error);
      return { success: false, error: error.message, data: [], totalCount: 0 };
    }

    if (!rawTransfers || rawTransfers.length === 0) {
      return { success: true, data: [], totalCount: 0 };
    }

    // Collect all involved agent IDs to fetch their names
    const agentIds = Array.from(
      new Set(
        rawTransfers.flatMap((t: any) => [t.from_agent_id, t.to_agent_id]).filter(Boolean)
      )
    );

    const { data: profiles } = await supabaseAdmin
      .from("profiles")
      .select("id, full_name, role")
      .in("id", agentIds);

    const profilesMap = new Map<string, { full_name: string; role: string }>();
    (profiles || []).forEach((p) => {
      profilesMap.set(p.id, { full_name: p.full_name, role: p.role });
    });

    const formattedData = rawTransfers.map((t: any) => {
      const fromProfile = profilesMap.get(t.from_agent_id);
      const toProfile = profilesMap.get(t.to_agent_id);

      return {
        id: t.id,
        expense_id: t.expense_id,
        from_agent_id: t.from_agent_id,
        to_agent_id: t.to_agent_id,
        amount: Number(t.amount) || 0,
        created_at: t.created_at,
        from_agent: {
          full_name: fromProfile?.full_name || "موظف",
          role: fromProfile?.role || "agent",
        },
        to_agent: {
          full_name: toProfile?.full_name || "موظف",
          role: toProfile?.role || "agent",
        },
      };
    });

    return { success: true, data: formattedData, totalCount: count || 0 };
  } catch (err: any) {
    console.error("getAdminCustodyTransfersPaginated unexpected error:", err);
    return { success: false, error: err.message, data: [], totalCount: 0 };
  }
}
