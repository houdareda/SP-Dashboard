"use server";

import { createClient as createSupabaseJsClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin, fetchAllRows } from "@/lib/supabaseAdmin";
import { revalidatePath } from "next/cache";
import { buildApprovedSumsByWallet, fundRequestMatchesWalletPhones } from "@/lib/fundUtils";
import { buildFullMarketingExpensesMap } from "@/lib/systemAssignmentUtils";

export interface WalletWithBalance {
  id: string;
  phone_number: string;
  esim_number?: string;
  is_active: boolean;
  start_of_month_balance: number;
  calculatedBalance: number;
  created_at: string;
  remainingLimit: number;
}

export interface ColleagueData {
  id: string;
  full_name: string;
  role: string;
}

export interface ExpenseTransferInput {
  toAgentId: string;
  amount: number;
}

export interface DailyExpensesInput {
  expenseDate: string; // 'YYYY-MM-DD'
  totalAmount: number;
  marketingExpenses?: Record<string, number>;
  marketing1?: number;
  marketing2?: number;
  marketing3?: number;
  personalExpense: number;
  transfers: ExpenseTransferInput[];
  totalCash: number;
  cashAfterExpenses: number;
  walletsBalances: { wallet_id: string; phone_number: string; balance: number }[];
  isPastDateRequest?: boolean;
}

export interface EditExpensesRequestInput {
  totalAmount: number;
  marketingExpenses?: Record<string, number>;
  marketing1?: number;
  marketing2?: number;
  marketing3?: number;
  personalExpense: number;
  transfers: { to_agent_id: string; amount: number }[];
  totalCash?: number;
  cashAfterExpenses?: number;
  walletsBalances?: { wallet_id: string; phone_number: string; balance: number }[];
}

export interface FundRequestInput {
  walletId: string;
  requestDate: string; // 'YYYY-MM-DD'
  amountRequested: number;
  isMultiWallet?: boolean;
  multiWalletData?: Array<{
    walletId: string;
    phoneNumber: string;
    esimNumber?: string;
    amount: number;
  }>;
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
 * Verifies the user's password using an isolated, stateless Supabase client
 * so the active browser session cookies are never rotated or overwritten.
 */
async function verifyUserPassword(email: string, passwordConfirm?: string): Promise<boolean> {
  if (!passwordConfirm) return false;
  try {
    const statelessClient = createSupabaseJsClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }
    );
    const { error } = await statelessClient.auth.signInWithPassword({
      email,
      password: passwordConfirm,
    });
    return !error;
  } catch {
    return false;
  }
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
 * Sums marketing expenses from the dynamic object, falling back to legacy columns.
 */
function sumMarketing(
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
 * Server-side validation of expenses amounts & custody transfers.
 * - No negative / non-finite amounts
 * - No transfer to self, no duplicated receivers, transfer amount > 0
 * - Total transfers must not exceed the custody available (after this report's own expenses)
 *
 * `custodyBeforeReport` = agent custody excluding the effect of this report.
 */
function validateExpenseAndTransfers(params: {
  userId: string;
  totalAmount: number;
  personalExpense: number;
  marketingValues: number[];
  transfers: { toAgentId: string; amount: number }[];
  custodyBeforeReport: number;
}): string | null {
  const { userId, totalAmount, personalExpense, marketingValues, transfers, custodyBeforeReport } = params;

  const isBad = (n: unknown) => typeof n !== "number" || !Number.isFinite(n) || n < 0;

  if (isBad(totalAmount) || isBad(personalExpense) || marketingValues.some(isBad)) {
    return "المصروفات يجب أن تكون أرقاماً صحيحة وغير سالبة.";
  }

  const seen = new Set<string>();
  let transfersSum = 0;
  for (const t of transfers) {
    if (typeof t.amount !== "number" || !Number.isFinite(t.amount) || t.amount <= 0) {
      return "مبلغ تحويل العهدة يجب أن يكون أكبر من الصفر.";
    }
    if (t.toAgentId === userId) {
      return "لا يمكنك تحويل العهدة لنفسك.";
    }
    if (seen.has(t.toAgentId)) {
      return "لا يمكن تحويل العهدة لنفس الزميل أكثر من مرة في نفس التقرير. يرجى دمج المبالغ في تحويل واحد.";
    }
    seen.add(t.toAgentId);
    transfersSum += t.amount;
  }

  if (transfersSum > 0) {
    const expensesSum = personalExpense + marketingValues.reduce((a, b) => a + b, 0);
    const availableForTransfers = Math.max(0, custodyBeforeReport - expensesSum);
    if (transfersSum - availableForTransfers > 0.001) {
      return `إجمالي تحويلات العهدة (${transfersSum.toLocaleString("en-US")} ج.م) أكبر من العهدة المتاحة لك (${availableForTransfers.toLocaleString("en-US")} ج.م) بعد خصم مصروفات هذا التقرير.`;
    }
  }

  return null;
}

/**
 * Verifies every transfer recipient exists and has an active account (is_active = true).
 */
async function verifyActiveTransferRecipients(agentIds: string[]): Promise<string | null> {
  const uniqueIds = Array.from(new Set(agentIds.filter(Boolean)));
  if (uniqueIds.length === 0) return null;

  const { data: recipients, error } = await supabaseAdmin
    .from("profiles")
    .select("id, full_name, is_active")
    .in("id", uniqueIds);

  if (error) return "حدث خطأ أثناء التحقق من حسابات المستلمين.";

  const map = new Map<string, any>((recipients || []).map((r: any) => [r.id, r]));
  for (const id of uniqueIds) {
    const rec = map.get(id);
    if (!rec) return "أحد الموظفين المحددين للتحويل غير موجود.";
    if (rec.is_active === false) {
      return `لا يمكن تحويل عهدة للموظف (${rec.full_name}) لأن حسابه موقوف حالياً.`;
    }
  }
  return null;
}

/**
 * Transfers belong to the expense day chosen by the agent, not the day the report was submitted.
 * Noon UTC keeps the same calendar day in Egypt (UTC+2/+3) and in UTC-based date filters.
 */
function transferTimestampForExpenseDate(expenseDate: string): string {
  return `${expenseDate}T12:00:00Z`;
}

/**
 * Fetches all active marketing system IDs dynamically so `daily_expenses.marketing_expenses`
 * always includes every active system (defaulting unassigned/unused systems to 0),
 * including any new systems added in the future.
 */
async function fetchActiveMarketingSystemIds(): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("marketing_systems")
    .select("id")
    .eq("is_active", true)
    .order("order_index", { ascending: true })
    .order("created_at", { ascending: true });

  if (error || !data) {
    console.error("fetchActiveMarketingSystemIds error:", error);
    return [];
  }
  return data.map((s: any) => s.id).filter(Boolean);
}

/**
 * Action: Submit a fund request
 */
export async function submitFundRequest(input: FundRequestInput, passwordConfirm?: string) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    const { walletId, requestDate, amountRequested, isMultiWallet, multiWalletData } = input;

    // 1. Basic validation
    if (isMultiWallet) {
      if (!multiWalletData || !Array.isArray(multiWalletData) || multiWalletData.length === 0) {
        return { success: false, error: "يرجى تحديد المحافظ والمبالغ المطلوبة." };
      }
      if (multiWalletData.length > 3) {
        return { success: false, error: "لا يمكن طلب الشحن لأكثر من 3 محافظ في المرة الواحدة." };
      }
      for (const item of multiWalletData) {
        if (!item.walletId) {
          return { success: false, error: "المحفظة المحددة غير صالحة." };
        }
        if (item.amount <= 0) {
          return { success: false, error: "يجب أن تكون المبالغ المطلوبة أكبر من الصفر." };
        }
      }
    } else {
      if (!walletId) {
        return { success: false, error: "المحفظة المحددة غير صالحة." };
      }
      if (amountRequested <= 0) {
        return { success: false, error: "يجب أن يكون المبلغ المطلوب أكبر من الصفر." };
      }
    }

    // 2. Validate date (Egypt local time constraints)
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const todayStr = formatter.format(new Date());
    const yesterdayStr = formatter.format(new Date(Date.now() - 86400000));

    if (requestDate !== todayStr && requestDate !== yesterdayStr) {
      return { success: false, error: "عذراً، يُسمح فقط باختيار تاريخ اليوم أو الأمس." };
    }

    // Verify user suspension status
    const { data: profile, error: profileErr } = await supabaseAdmin
      .from("profiles")
      .select("is_active, full_name")
      .eq("id", user.id)
      .single();

    if (profileErr || !profile || !profile.is_active) {
      return { success: false, error: "حسابك موقوف، غير مصرح لك باتخاذ أي إجراء." };
    }

    const currentMonthStr = todayStr.substring(0, 7);
    const startOfMonth = `${currentMonthStr}-01`;
    const lastDay = new Date(Number(currentMonthStr.substring(0, 4)), Number(currentMonthStr.substring(5, 7)), 0).getDate();
    const endOfMonth = `${currentMonthStr}-${String(lastDay).padStart(2, "0")}`;

    // Fetch all approved requests for this agent in the current month (covers both single & multi-wallet breakdowns)
    const { data: approvedRequestsThisMonth } = await supabaseAdmin
      .from("fund_requests")
      .select("wallet_id, amount_approved, is_multi_wallet, multi_wallet_data")
      .eq("agent_id", user.id)
      .eq("status", "approved")
      .gte("request_date", startOfMonth)
      .lte("request_date", endOfMonth);

    const approvedByWallet = buildApprovedSumsByWallet(approvedRequestsThisMonth || []);

    // Verify active wallets belong to the agent and check 200k balance limit constraint
    if (isMultiWallet && multiWalletData) {
      const seenWallets = new Set<string>();
      for (const wItem of multiWalletData) {
        if (seenWallets.has(wItem.walletId)) {
          return { success: false, error: `لا يمكن تكرار نفس المحفظة (${wItem.phoneNumber}) في نفس الطلب.` };
        }
        seenWallets.add(wItem.walletId);
      }

      const requestedIds = multiWalletData.map((w) => w.walletId);
      const { data: fetchedWallets, error: wErr } = await supabaseAdmin
        .from("wallets")
        .select("id, is_active, start_of_month_balance, phone_number")
        .in("id", requestedIds)
        .eq("agent_id", user.id);

      if (wErr) {
        return { success: false, error: "حدث خطأ أثناء التحقق من المحافظ المحددة." };
      }

      const walletMap = new Map<string, any>((fetchedWallets || []).map((w: any) => [w.id, w]));

      for (const wItem of multiWalletData) {
        const wDetail = walletMap.get(wItem.walletId);
        if (!wDetail) {
          return { success: false, error: `المحفظة المحددة (${wItem.phoneNumber}) غير صحيحة أو لا تنتمي إليك.` };
        }
        if (!wDetail.is_active) {
          return { success: false, error: `المحفظة (${wItem.phoneNumber}) غير نشطة حالياً.` };
        }

        const starting = Number(wDetail.start_of_month_balance) || 0;
        const approvedSum = approvedByWallet[wItem.walletId] || 0;
        const totalConsumed = starting + approvedSum;
        const available = Math.max(0, 200000 - totalConsumed);

        if (wItem.amount > available) {
          return {
            success: false,
            error: `لا يمكنك طلب (${wItem.amount.toLocaleString("en-US")} ج.م) للمحفظة (${wDetail.phone_number}). المتاح لها هذا الشهر هو (${available.toLocaleString("en-US")} ج.م) لتجنب تجاوز الحد الأقصى للرصيد (200 ألف ج.م).`,
          };
        }
      }
    } else {
      // Verify single wallet
      const { data: walletDetail, error: wErr } = await supabaseAdmin
        .from("wallets")
        .select("id, is_active, start_of_month_balance")
        .eq("id", walletId)
        .eq("agent_id", user.id)
        .single();

      if (wErr || !walletDetail) {
        return { success: false, error: "المحفظة المحددة غير صحيحة أو لا تنتمي إليك." };
      }
      if (!walletDetail.is_active) {
        return { success: false, error: "المحفظة المحددة غير نشطة حالياً." };
      }

      const starting = Number(walletDetail.start_of_month_balance) || 0;
      const approvedSum = approvedByWallet[walletId] || 0;
      const totalConsumed = starting + approvedSum;
      const available = Math.max(0, 200000 - totalConsumed);

      if (amountRequested > available) {
        return {
          success: false,
          error: `لا يمكنك طلب (${amountRequested.toLocaleString("en-US")} ج.م). المتاح لك هذا الشهر لهذه المحفظة هو (${available.toLocaleString("en-US")} ج.م) فقط لتجنب تجاوز الحد الأقصى للرصيد (200 ألف ج.م).`,
        };
      }
    }

    // 3. Limit validation using admin client (max 2 fund requests per day)
    const { count, error: countError } = await supabaseAdmin
      .from("fund_requests")
      .select("id", { count: "exact", head: true })
      .eq("agent_id", user.id)
      .eq("request_date", requestDate)
      .in("status", ["pending", "approved"]);

    if (countError) {
      console.error("Error counting daily requests:", countError);
      return { success: false, error: "حدث خطأ أثناء التحقق من حد الطلبات اليومي." };
    }

    if (count !== null && count >= 2) {
      return {
        success: false,
        error: "لقد استنفذت الحد الأقصى للطلبات (2) لهذا التاريخ",
      };
    }

    // 4. Password validation
    if (!user.email) {
      return { success: false, error: "لم يتم العثور على البريد الإلكتروني للمستخدم." };
    }

    const isPasswordValid = await verifyUserPassword(user.email, passwordConfirm);
    if (!isPasswordValid) {
      return { success: false, error: "كلمة المرور غير صحيحة. يرجى المحاولة مرة أخرى." };
    }

    // 5. Insert request as 'pending'
    const insertPayload: any = {
      agent_id: user.id,
      wallet_id: walletId,
      request_date: requestDate,
      amount_requested: amountRequested,
      status: "pending",
      is_multi_wallet: !!isMultiWallet,
    };

    if (isMultiWallet && multiWalletData) {
      const mappedMultiData = multiWalletData.map((item) => ({
        wallet_id: item.walletId,
        phone_number: item.phoneNumber,
        esim_number: item.esimNumber || "",
        amount_requested: item.amount,
        amount_approved: item.amount,
      }));
      insertPayload.multi_wallet_data = mappedMultiData;
    }

    const { data: request, error: insertError } = await supabaseAdmin
      .from("fund_requests")
      .insert(insertPayload)
      .select()
      .single();

    if (insertError) {
      console.error("Error inserting fund request:", insertError);
      return { success: false, error: `فشل إرسال الطلب: ${insertError.message}` };
    }

    // 6. Send notifications to admins and accountants
    try {
      const { data: staffMembers } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .in("role", ["admin", "accountant"])
        .eq("is_active", true);

      if (staffMembers && staffMembers.length > 0) {
        const title = isMultiWallet ? "طلب شحن رصيد متعدد جديد" : "طلب شحن رصيد جديد";
        const message = `قام الموظف ${profile.full_name} بطلب شحن رصيد بقيمة ${amountRequested.toLocaleString("en-US")} ج.م`;
        
        await Promise.all(
          staffMembers.map((staff) => createNotification(staff.id, title, message))
        );
      }
    } catch (notifErr) {
      console.error("Failed to send fund request notifications:", notifErr);
    }

    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/logs");

    return { success: true, request };
  } catch (err: any) {
    console.error("submitFundRequest error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Get all colleagues
 */
export async function getColleagues() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    const { data, error } = await supabaseAdmin
      .from("profiles")
      .select("id, full_name, role")
      .in("role", ["agent", "senioragent"])
      .eq("is_active", true)
      .neq("id", user.id)
      .order("full_name");

    if (error) {
      console.error("Error fetching colleagues:", error);
      return { success: false, error: `فشل جلب الزملاء: ${error.message}` };
    }

    return { success: true, colleagues: (data || []) as ColleagueData[] };
  } catch (err: any) {
    console.error("getColleagues error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Helper: Calculate date bounds in Egypt timezone (Africa/Cairo)
 */
function getEgyptDateBounds() {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const hourFormatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Cairo",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const currentHour = parseInt(hourFormatter.format(now), 10);
  const isTodayOpen = currentHour >= 12; // Today's expenses only open at or after 12:00 PM (noon)

  const todayStr = formatter.format(now);
  const yesterdayStr = formatter.format(new Date(now.getTime() - 86400000));
  const twoDaysAgoStr = formatter.format(new Date(now.getTime() - 2 * 86400000));

  const [y, m, d] = todayStr.split("-").map(Number);
  const targetDate = new Date(Date.UTC(y, m - 1 - 2, d));
  const expectedMonth = (((m - 1 - 2) % 12) + 12) % 12;
  if (targetDate.getUTCMonth() !== expectedMonth) {
    targetDate.setUTCDate(0);
  }
  const twoMonthsAgoStr = targetDate.toISOString().slice(0, 10);

  return { todayStr, yesterdayStr, twoDaysAgoStr, twoMonthsAgoStr, isTodayOpen, currentHour };
}

/**
 * Action: Check whether an expense report or a pending expense request already exists for a given date,
 * and also check if the previous 2 days (yesterday & day before yesterday) have missing expenses.
 */
export async function checkDateExpenseAvailability(dateStr: string) {
  try {
    const user = await getCurrentUser();
    if (!user || !dateStr) {
      return {
        success: false,
        hasExistingExpense: false,
        hasPendingRequest: false,
        prevDay1: "",
        prevDay2: "",
        missingPrevDay1: false,
        missingPrevDay2: false,
      };
    }

    const [y, m, d] = dateStr.split("-").map(Number);
    const prevDay1 = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
    const prevDay2 = new Date(Date.UTC(y, m - 1, d - 2)).toISOString().slice(0, 10);

    const [{ data: existingRecords }, { data: pendingRequests }] = await Promise.all([
      supabaseAdmin
        .from("daily_expenses")
        .select("expense_date")
        .eq("agent_id", user.id)
        .in("expense_date", [dateStr, prevDay1, prevDay2]),
      supabaseAdmin
        .from("edit_expense_requests")
        .select("id, requested_changes")
        .eq("agent_id", user.id)
        .eq("status", "pending"),
    ]);

    const existingDatesSet = new Set((existingRecords || []).map((r: any) => r.expense_date));
    const pendingDatesSet = new Set(
      (pendingRequests || [])
        .map((r: any) => r.requested_changes?.expense_date)
        .filter(Boolean)
    );

    const hasExistingExpense = existingDatesSet.has(dateStr);
    const hasPendingRequest = pendingDatesSet.has(dateStr);
    const isPrevDay1Covered = existingDatesSet.has(prevDay1) || pendingDatesSet.has(prevDay1);
    const isPrevDay2Covered = existingDatesSet.has(prevDay2) || pendingDatesSet.has(prevDay2);

    return {
      success: true,
      hasExistingExpense,
      hasPendingRequest,
      prevDay1,
      prevDay2,
      missingPrevDay1: !isPrevDay1Covered,
      missingPrevDay2: !isPrevDay2Covered,
    };
  } catch (err) {
    console.error("checkDateExpenseAvailability error:", err);
    return {
      success: false,
      hasExistingExpense: false,
      hasPendingRequest: false,
      prevDay1: "",
      prevDay2: "",
      missingPrevDay1: false,
      missingPrevDay2: false,
    };
  }
}

/**
 * Action: Submit daily expenses report (Direct for Today/Yesterday, or Pending Request for Past Dates up to 2 months)
 */
export async function submitDailyExpenses(input: DailyExpensesInput, passwordConfirm?: string) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    const {
      expenseDate,
      totalAmount,
      marketingExpenses,
      marketing1,
      marketing2,
      marketing3,
      personalExpense,
      transfers,
      totalCash,
      isPastDateRequest,
    } = input;

    // 1. Basic validation
    if (!expenseDate) {
      return { success: false, error: "تاريخ التقرير مطلوب." };
    }

    const { todayStr, yesterdayStr, twoDaysAgoStr, twoMonthsAgoStr, isTodayOpen } = getEgyptDateBounds();

    // Enforce 12:00 PM (Noon) rule for today's expenses
    if (expenseDate === todayStr && !isTodayOpen) {
      return {
        success: false,
        error: `عذراً، لا يُفتح تسجيل مصاريف اليوم الحالي (${todayStr}) إلا بعد الساعة 12:00 ظهراً (بعد مرور 12 ساعة من بداية اليوم). يمكنك حالياً إغلاق مصاريف يوم أمس (${yesterdayStr}).`,
      };
    }

    const maxAllowedDate = isTodayOpen ? todayStr : yesterdayStr;

    if (isPastDateRequest) {
      if (expenseDate < twoMonthsAgoStr || expenseDate > maxAllowedDate) {
        return {
          success: false,
          error: `عذراً، يُسمح باختيار تاريخ سابق بحد أقصى شهرين من تاريخ اليوم (من ${twoMonthsAgoStr} إلى ${maxAllowedDate}).`,
        };
      }
    } else {
      const allowedNormalDates = isTodayOpen
        ? [todayStr, yesterdayStr]
        : [yesterdayStr, twoDaysAgoStr];

      if (!allowedNormalDates.includes(expenseDate)) {
        return {
          success: false,
          error: isTodayOpen
            ? "عذراً، يُسمح فقط باختيار تاريخ اليوم أو الأمس في الإغلاق المباشر."
            : `عذراً، قبل الساعة 12:00 ظهراً يُسمح فقط بإغلاق مصاريف يوم أمس (${yesterdayStr}) أو اليوم السابق له (${twoDaysAgoStr}).`,
        };
      }
    }

    // Verify user profile is active
    const { data: profile, error: profileErr } = await supabaseAdmin
      .from("profiles")
      .select("is_active, full_name")
      .eq("id", user.id)
      .single();

    if (profileErr || !profile || !profile.is_active) {
      return { success: false, error: "حسابك موقوف، غير مصرح لك باتخاذ أي إجراء." };
    }

    // 2. Double submission validation (check both daily_expenses AND pending edit_expense_requests for this date)
    const { data: existingRecord, error: checkError } = await supabaseAdmin
      .from("daily_expenses")
      .select("id")
      .eq("agent_id", user.id)
      .eq("expense_date", expenseDate)
      .maybeSingle();

    if (checkError) {
      console.error("Error checking existing daily expense:", checkError);
      return { success: false, error: "حدث خطأ أثناء التحقق من حالة الإغلاق اليومي." };
    }

    if (existingRecord) {
      return {
        success: false,
        error: `عفواً، توجد مصاريف مضافة ومسجلة بالفعل في هذا التاريخ (${expenseDate})! لا يمكن إغلاق اليوم المالي أو إرسال مصاريف جديدة لنفس التاريخ.`,
      };
    }

    const { data: pendingReqs, error: pendingCheckErr } = await supabaseAdmin
      .from("edit_expense_requests")
      .select("id, requested_changes")
      .eq("agent_id", user.id)
      .eq("status", "pending");

    if (pendingCheckErr) {
      console.error("Error checking pending expense requests:", pendingCheckErr);
      return { success: false, error: "حدث خطأ أثناء التحقق من الطلبات المعلقة." };
    }

    const hasPendingForSameDate = (pendingReqs || []).some(
      (r: any) => r.requested_changes?.expense_date === expenseDate
    );

    if (hasPendingForSameDate) {
      return {
        success: false,
        error: `عفواً، لقد قمت بإرسال طلب مصاريف لهذا التاريخ (${expenseDate}) مسبقاً وهو قيد المراجعة حالياً لدى الإدارة والـ Senior Agent.`,
      };
    }

    // 2-B. Validate amounts & custody transfers on the server
    {
      const mObjForCheck = marketingExpenses || {};
      const marketingValuesForCheck = Object.keys(mObjForCheck).length > 0
        ? Object.values(mObjForCheck).map((v) => Number(v))
        : [marketing1, marketing2, marketing3].map((v) => Number(v ?? 0));
      const custodyBefore = await getAgentCurrentCustody(user.id);
      const validationError = validateExpenseAndTransfers({
        userId: user.id,
        totalAmount: Number(totalAmount),
        personalExpense: Number(personalExpense),
        marketingValues: marketingValuesForCheck,
        transfers: transfers || [],
        custodyBeforeReport: custodyBefore,
      });
      if (validationError) {
        return { success: false, error: validationError };
      }
      const recipientError = await verifyActiveTransferRecipients(
        (transfers || []).map((t) => t.toAgentId)
      );
      if (recipientError) {
        return { success: false, error: recipientError };
      }
    }

    // 3. Password validation
    if (!user.email) {
      return { success: false, error: "لم يتم العثور على البريد الإلكتروني للمستخدم." };
    }

    const isPasswordValid = await verifyUserPassword(user.email, passwordConfirm);
    if (!isPasswordValid) {
      return { success: false, error: "كلمة المرور غير صحيحة. يرجى المحاولة مرة أخرى." };
    }

    // Prepare marketing expenses object dynamically normalized across ALL active systems
    const activeSystemIds = await fetchActiveMarketingSystemIds();
    const mExpensesObj = buildFullMarketingExpensesMap(activeSystemIds, marketingExpenses, {
      marketing1,
      marketing2,
      marketing3,
    });
    const legacyM1 =
      marketing1 !== undefined
        ? marketing1
        : Number(mExpensesObj["11111111-1111-1111-1111-111111111111"] || 0);
    const legacyM2 =
      marketing2 !== undefined
        ? marketing2
        : Number(mExpensesObj["22222222-2222-2222-2222-222222222222"] || 0);
    const legacyM3 =
      marketing3 !== undefined
        ? marketing3
        : Number(mExpensesObj["33333333-3333-3333-3333-333333333333"] || 0);

    // 4-A. If this is a Past-Date Expense Request (or backdated submission requiring Admin/SeniorAgent approval)
    if (isPastDateRequest) {
      const dbRequestedChanges = {
        is_new_expense: true,
        expense_date: expenseDate,
        total_amount: totalAmount,
        marketing_expenses: mExpensesObj,
        marketing_1: legacyM1,
        marketing_2: legacyM2,
        marketing_3: legacyM3,
        personal_expense: personalExpense,
        transfers: (transfers || []).map((t) => ({
          to_agent_id: t.toAgentId,
          amount: t.amount,
        })),
        total_cash: totalCash,
      };

      const { error: insertReqError } = await supabaseAdmin
        .from("edit_expense_requests")
        .insert({
          expense_id: null,
          agent_id: user.id,
          status: "pending",
          requested_changes: dbRequestedChanges,
        });

      if (insertReqError) {
        console.error("Error inserting past-date expense request:", insertReqError);
        return { success: false, error: `فشل إرسال طلب المصاريف السابقة: ${insertReqError.message}` };
      }

      // Send real-time notifications to admins and senior agents
      try {
        const { data: staffMembers } = await supabaseAdmin
          .from("profiles")
          .select("id")
          .in("role", ["admin", "senioragent"])
          .eq("is_active", true);

        if (staffMembers && staffMembers.length > 0) {
          const title = "طلب إضافة مصاريف بتاريخ سابق";
          const message = `قام الموظف ${profile.full_name} بتقديم طلب اعتماد مصاريف ليوم سابق بتاريخ ${expenseDate} بإجمالي ${Number(totalAmount).toLocaleString("en-US")} ج.م`;

          await Promise.all(
            staffMembers.map((staff) => createNotification(staff.id, title, message))
          );
        }
      } catch (notifErr) {
        console.error("Failed to send past-date expense request notifications:", notifErr);
      }

      revalidatePath("/dashboard/operations");
      revalidatePath("/dashboard/logs");
      revalidatePath("/dashboard/management/edit-requests");
      revalidatePath("/dashboard/management/history");

      return { success: true, isPendingApproval: true };
    }

    // 4-B. Insert main expense record directly (Normal Mode: Today / Yesterday)
    const { data: insertedExpense, error: expenseInsertError } = await supabaseAdmin
      .from("daily_expenses")
      .insert({
        agent_id: user.id,
        expense_date: expenseDate,
        total_amount: totalAmount,
        marketing_expenses: mExpensesObj,
        marketing_1: legacyM1,
        marketing_2: legacyM2,
        marketing_3: legacyM3,
        personal_expense: personalExpense,
        total_cash: totalCash,
      })
      .select("id")
      .single();

    if (expenseInsertError) {
      console.error("Error inserting daily expense:", expenseInsertError);
      return { success: false, error: `فشل تسجيل اليوم المالي: ${expenseInsertError.message}` };
    }

    // 5. Insert transfers if they exist
    if (transfers && transfers.length > 0) {
      const transfersToInsert = transfers.map((t) => ({
        expense_id: insertedExpense.id,
        from_agent_id: user.id,
        to_agent_id: t.toAgentId,
        amount: t.amount,
        created_at: transferTimestampForExpenseDate(expenseDate),
      }));

      const { error: transfersInsertError } = await supabaseAdmin
        .from("expense_transfers")
        .insert(transfersToInsert);

      if (transfersInsertError) {
        console.error("Error inserting transfers, rolling back daily expense:", transfersInsertError);
        // Rollback daily expense insert
        await supabaseAdmin
          .from("daily_expenses")
          .delete()
          .eq("id", insertedExpense.id);

        return { success: false, error: `فشل تسجيل تحويلات العهدة: ${transfersInsertError.message}` };
      }

      // Send notifications to each receiving agent
      try {
        const senderName = profile?.full_name || "زميلك";

        for (const t of transfers) {
          if (t.toAgentId && t.amount > 0) {
            const title = "تحويل عهدة وارد جديد";
            const message = `قام الموظف (${senderName}) بتحويل مبلغ (${t.amount.toLocaleString("en-US")} ج.م) إلى حساب العهدة الخاص بك.`;
            await createNotification(t.toAgentId, title, message);
          }
        }
      } catch (notifErr) {
        console.error("Error sending custody transfer notifications:", notifErr);
      }
    }

    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/logs");
    return { success: true, isPendingApproval: false };
  } catch (err: any) {
    console.error("submitDailyExpenses error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Get daily expense report details for a specific date
 */
export async function getExpenseReportForDate(dateStr: string) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    const { data: expense, error: expenseError } = await supabaseAdmin
      .from("daily_expenses")
      .select("*")
      .eq("agent_id", user.id)
      .eq("expense_date", dateStr)
      .maybeSingle();

    if (expenseError) {
      console.error("Error fetching daily expense report:", expenseError);
      return { success: false, error: "حدث خطأ أثناء فحص البيانات." };
    }

    if (!expense) {
      return { success: true, found: false };
    }

    // Fetch associated transfers
    const { data: transfers, error: transfersError } = await supabaseAdmin
      .from("expense_transfers")
      .select("to_agent_id, amount")
      .eq("expense_id", expense.id);

    if (transfersError) {
      console.error("Error fetching transfers for date:", transfersError);
    }

    return {
      success: true,
      found: true,
      report: {
        id: expense.id,
        totalAmount: Number(expense.total_amount) || 0,
        marketingExpenses: expense.marketing_expenses || {},
        marketing1: Number(expense.marketing_1) || 0,
        marketing2: Number(expense.marketing_2) || 0,
        marketing3: Number(expense.marketing_3) || 0,
        personalExpense: Number(expense.personal_expense) || 0,
        expenseDate: expense.expense_date,
        totalCash: Number(expense.total_cash) || 0,
        walletsBalances: expense.wallets_balances || [],
      },
      transfers: (transfers || []).map((t) => ({
        toAgentId: t.to_agent_id,
        amount: Number(t.amount) || 0,
      })),
    };
  } catch (err: any) {
    console.error("getExpenseReportForDate error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Submit an edit expense request
 */
export async function submitEditExpenseRequest(
  expenseId: string,
  requestedChanges: EditExpensesRequestInput,
  passwordConfirm?: string
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    if (!expenseId) {
      return { success: false, error: "معرف التقرير الأصلي مطلوب." };
    }
    if (!requestedChanges) {
      return { success: false, error: "التعديلات المطلوبة فارغة." };
    }

    // Verify user profile is active
    const { data: profile, error: profileErr } = await supabaseAdmin
      .from("profiles")
      .select("is_active, full_name")
      .eq("id", user.id)
      .single();

    if (profileErr || !profile || !profile.is_active) {
      return { success: false, error: "حسابك موقوف، غير مصرح لك باتخاذ أي إجراء." };
    }

    // 1. Check for duplicate pending requests
    const { data: existingPending, error: checkError } = await supabaseAdmin
      .from("edit_expense_requests")
      .select("id")
      .eq("expense_id", expenseId)
      .eq("status", "pending")
      .maybeSingle();

    if (checkError) {
      console.error("Error checking duplicate edit requests:", checkError);
      return { success: false, error: "حدث خطأ أثناء التحقق من طلبات التعديل السابقة." };
    }

    if (existingPending) {
      return {
        success: false,
        error: "يوجد طلب تعديل قيد المراجعة لهذا التقرير بالفعل، يرجى انتظار رد الإدارة",
      };
    }

    // 2. Fetch original expense details and transfers to verify if changes were actually made
    const { data: originalExpense, error: originalError } = await supabaseAdmin
      .from("daily_expenses")
      .select("*")
      .eq("id", expenseId)
      .single();

    if (originalError || !originalExpense) {
      console.error("Error fetching original expense for change check:", originalError);
      return { success: false, error: "فشل العثور على التقرير المالي الأصلي للتحقق." };
    }

    const { data: originalTransfers, error: transError } = await supabaseAdmin
      .from("expense_transfers")
      .select("to_agent_id, amount")
      .eq("expense_id", expenseId);

    if (transError) {
      console.error("Error fetching original transfers for change check:", transError);
    }

    // 2-B. Validate amounts & custody transfers on the server
    {
      const reqMForCheck = requestedChanges.marketingExpenses || {};
      const marketingValuesForCheck = Object.keys(reqMForCheck).length > 0
        ? Object.values(reqMForCheck).map((v) => Number(v))
        : [requestedChanges.marketing1, requestedChanges.marketing2, requestedChanges.marketing3].map((v) => Number(v ?? 0));

      // Custody as if this report didn't exist: add back its own expenses & sent transfers
      const currentCustody = await getAgentCurrentCustody(originalExpense.agent_id);
      const originalSpent =
        (Number(originalExpense.personal_expense) || 0) +
        sumMarketing(
          originalExpense.marketing_expenses,
          originalExpense.marketing_1,
          originalExpense.marketing_2,
          originalExpense.marketing_3
        ) +
        (originalTransfers || []).reduce((s, t) => s + (Number(t.amount) || 0), 0);

      const validationError = validateExpenseAndTransfers({
        userId: originalExpense.agent_id,
        totalAmount: Number(requestedChanges.totalAmount),
        personalExpense: Number(requestedChanges.personalExpense),
        marketingValues: marketingValuesForCheck,
        transfers: (requestedChanges.transfers || []).map((t) => ({
          toAgentId: t.to_agent_id,
          amount: Number(t.amount),
        })),
        custodyBeforeReport: currentCustody + originalSpent,
      });
      if (validationError) {
        return { success: false, error: validationError };
      }
      const recipientError = await verifyActiveTransferRecipients(
        (requestedChanges.transfers || []).map((t) => t.to_agent_id)
      );
      if (recipientError) {
        return { success: false, error: recipientError };
      }
    }

    // Compare fields
    const isPersonalChanged = Number(requestedChanges.personalExpense) !== Number(originalExpense.personal_expense);
    const isTotalChanged = Number(requestedChanges.totalAmount) !== Number(originalExpense.total_amount);

    // Compare marketing expenses
    let isMarketingChanged = false;
    const reqM = requestedChanges.marketingExpenses || {};
    const origM = (originalExpense.marketing_expenses && typeof originalExpense.marketing_expenses === "object" && Object.keys(originalExpense.marketing_expenses).length > 0)
      ? originalExpense.marketing_expenses
      : {
          '11111111-1111-1111-1111-111111111111': Number(originalExpense.marketing_1) || 0,
          '22222222-2222-2222-2222-222222222222': Number(originalExpense.marketing_2) || 0,
          '33333333-3333-3333-3333-333333333333': Number(originalExpense.marketing_3) || 0,
        };

    const allSysKeys = new Set([...Object.keys(reqM), ...Object.keys(origM)]);
    for (const sysId of allSysKeys) {
      if (Math.abs(Number(reqM[sysId] || 0) - Number(origM[sysId] || 0)) > 0.001) {
        isMarketingChanged = true;
        break;
      }
    }

    const legacyM1Changed = requestedChanges.marketing1 !== undefined && Number(requestedChanges.marketing1) !== Number(originalExpense.marketing_1);
    const legacyM2Changed = requestedChanges.marketing2 !== undefined && Number(requestedChanges.marketing2) !== Number(originalExpense.marketing_2);
    const legacyM3Changed = requestedChanges.marketing3 !== undefined && Number(requestedChanges.marketing3) !== Number(originalExpense.marketing_3);

    // Compare transfers
    const origTransfersMap: Record<string, number> = {};
    (originalTransfers || []).forEach((t) => {
      origTransfersMap[t.to_agent_id] = Number(t.amount);
    });

    const reqTransfersMap: Record<string, number> = {};
    (requestedChanges.transfers || []).forEach((t) => {
      reqTransfersMap[t.to_agent_id] = Number(t.amount);
    });

    const origKeys = Object.keys(origTransfersMap);
    const reqKeys = Object.keys(reqTransfersMap);

    let isTransfersChanged = false;
    if (origKeys.length !== reqKeys.length) {
      isTransfersChanged = true;
    } else {
      for (const key of origKeys) {
        if (origTransfersMap[key] !== reqTransfersMap[key]) {
          isTransfersChanged = true;
          break;
        }
      }
    }

    const isTotalCashChanged = requestedChanges.totalCash !== undefined && Number(requestedChanges.totalCash) !== Number(originalExpense.total_cash);

    const hasAnyChanges = isPersonalChanged || isMarketingChanged || legacyM1Changed || legacyM2Changed || legacyM3Changed || isTotalChanged || isTransfersChanged || isTotalCashChanged;

    if (!hasAnyChanges) {
      return { success: false, error: "لم تقم بتعديل أي قيم. يجب تغيير قيمة واحدة على الأقل لتقديم طلب تعديل." };
    }

    // Format changes to JSON specification (normalized across all active marketing systems)
    const activeSystemIds = await fetchActiveMarketingSystemIds();
    const normalizedEditMarketing = buildFullMarketingExpensesMap(activeSystemIds, reqM, {
      marketing1: requestedChanges.marketing1 ?? Number(originalExpense.marketing_1 || 0),
      marketing2: requestedChanges.marketing2 ?? Number(originalExpense.marketing_2 || 0),
      marketing3: requestedChanges.marketing3 ?? Number(originalExpense.marketing_3 || 0),
    });

    const dbRequestedChanges = {
      total_amount: requestedChanges.totalAmount,
      marketing_expenses: normalizedEditMarketing,
      marketing_1:
        normalizedEditMarketing["11111111-1111-1111-1111-111111111111"] ??
        requestedChanges.marketing1 ??
        Number(originalExpense.marketing_1 || 0),
      marketing_2:
        normalizedEditMarketing["22222222-2222-2222-2222-222222222222"] ??
        requestedChanges.marketing2 ??
        Number(originalExpense.marketing_2 || 0),
      marketing_3:
        normalizedEditMarketing["33333333-3333-3333-3333-333333333333"] ??
        requestedChanges.marketing3 ??
        Number(originalExpense.marketing_3 || 0),
      personal_expense: requestedChanges.personalExpense,
      transfers: requestedChanges.transfers.map((t) => ({
        to_agent_id: t.to_agent_id,
        amount: t.amount,
      })),
      total_cash: requestedChanges.totalCash !== undefined ? requestedChanges.totalCash : Number(originalExpense.total_cash || 0),
    };

    // 3. Insert pending request
    const { error: insertError } = await supabaseAdmin
      .from("edit_expense_requests")
      .insert({
        expense_id: expenseId,
        agent_id: user.id,
        status: "pending",
        requested_changes: dbRequestedChanges,
      });

    if (insertError) {
      console.error("Error inserting edit expense request:", insertError);
      return { success: false, error: `فشل تسجيل طلب التعديل: ${insertError.message}` };
    }

    // 4. Send real-time notifications to admins and senior agents
    try {
      const { data: staffMembers } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .in("role", ["admin", "senioragent"])
        .eq("is_active", true);

      if (staffMembers && staffMembers.length > 0) {
        const title = "طلب تعديل مصاريف جديد";
        const message = `قام الموظف ${profile.full_name} بتقديم طلب تعديل مصاريف لتقرير يوم ${originalExpense.expense_date}`;
        
        await Promise.all(
          staffMembers.map((staff) => createNotification(staff.id, title, message))
        );
      }
    } catch (notifErr) {
      console.error("Failed to send edit request notifications:", notifErr);
    }

    revalidatePath("/dashboard/operations");
    revalidatePath("/dashboard/logs");
    return { success: true };
  } catch (err: any) {
    console.error("submitEditExpenseRequest error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Get wallets of logged-in agent with calculated balances for current month
 */
export async function getAgentWalletsWithBalances() {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    // Verify user profile is active
    const { data: profile, error: profileErr } = await supabaseAdmin
      .from("profiles")
      .select("is_active")
      .eq("id", user.id)
      .single();

    if (profileErr || !profile || !profile.is_active) {
      return { success: false, error: "الحساب موقوف حالياً." };
    }

    // Fetch active wallets owned by the agent
    const { data: wallets, error: walletsError } = await supabaseAdmin
      .from("wallets")
      .select("*")
      .eq("agent_id", user.id)
      .eq("is_active", true);

    if (walletsError) {
      console.error("Error fetching agent wallets:", walletsError);
      return { success: false, error: "حدث خطأ أثناء جلب المحافظ." };
    }

    if (!wallets || wallets.length === 0) {
      return { success: true, wallets: [] };
    }

    // Calculate balances based on approved requests this month
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
    });
    const parts = formatter.formatToParts(new Date());
    const year = parts.find((p) => p.type === "year")?.value;
    const month = parts.find((p) => p.type === "month")?.value;

    let walletCalculatedList: WalletWithBalance[] = [];

    if (year && month) {
      const startOfMonth = `${year}-${month}-01`;
      const lastDay = new Date(Number(year), Number(month), 0).getDate();
      const endOfMonth = `${year}-${month}-${String(lastDay).padStart(2, "0")}`;

      const { data: approvedRequests } = await supabaseAdmin
        .from("fund_requests")
        .select("wallet_id, amount_approved, is_multi_wallet, multi_wallet_data")
        .eq("agent_id", user.id)
        .eq("status", "approved")
        .gte("request_date", startOfMonth)
        .lte("request_date", endOfMonth);

      const approvedByWallet = buildApprovedSumsByWallet(approvedRequests || []);

      walletCalculatedList = wallets.map((w) => {
        const starting = Number(w.start_of_month_balance) || 0;
        const approvedSum = approvedByWallet[w.id] || 0;
        const calculatedBalance = starting + approvedSum;
        const remainingLimit = Math.max(0, 200000 - calculatedBalance);

        return {
          id: w.id,
          phone_number: w.phone_number,
          esim_number: w.esim_number,
          is_active: w.is_active,
          start_of_month_balance: starting,
          calculatedBalance,
          remainingLimit,
          created_at: w.created_at,
        };
      });
    } else {
      walletCalculatedList = wallets.map((w) => ({
        id: w.id,
        phone_number: w.phone_number,
        esim_number: w.esim_number,
        is_active: w.is_active,
        start_of_month_balance: Number(w.start_of_month_balance) || 0,
        calculatedBalance: Number(w.start_of_month_balance) || 0,
        remainingLimit: Math.max(0, 200000 - (Number(w.start_of_month_balance) || 0)),
        created_at: w.created_at,
      }));
    }

    return { success: true, wallets: walletCalculatedList };
  } catch (err: any) {
    console.error("getAgentWalletsWithBalances error:", err);
    return { success: false, error: err.message || "حدث خطأ غير متوقع." };
  }
}

/**
 * Action: Get fund requests for logged-in agent with filters and pagination
 */
export async function getAgentFundRequestsPaginated(params: {
  page: number;
  limit: number;
  startDate?: string;
  endDate?: string;
  status?: string;
  walletPhoneNumbers?: string[];
}) {
  try {
    const user = await getCurrentUser();
    if (!user) return { success: false, error: "غير مصرح بالعملية" };

    const supabase = await createClient();

    let query = supabase
      .from("fund_requests")
      .select(`
        *,
        wallet:wallets(phone_number),
        reviewer:profiles!fund_requests_approved_by_fkey(full_name)
      `, { count: "exact" })
      .eq("agent_id", user.id);

    if (params.startDate) {
      query = query.gte("request_date", params.startDate);
    }
    if (params.endDate) {
      query = query.lte("request_date", params.endDate);
    }
    if (params.status && params.status !== "all") {
      query = query.eq("status", params.status);
    }

    if (params.walletPhoneNumbers && params.walletPhoneNumbers.length > 0) {
      const { data, error } = await query.order("created_at", { ascending: false });
      if (error) throw error;

      const matched = (data || []).filter((req: any) =>
        fundRequestMatchesWalletPhones(req, params.walletPhoneNumbers!)
      );
      const start = (params.page - 1) * params.limit;
      return {
        success: true,
        data: matched.slice(start, start + params.limit),
        totalCount: matched.length,
      };
    }

    const { data, count, error } = await query
      .order("created_at", { ascending: false })
      .range((params.page - 1) * params.limit, params.page * params.limit - 1);

    if (error) throw error;

    return { success: true, data: data || [], totalCount: count || 0 };
  } catch (err: any) {
    console.error("getAgentFundRequestsPaginated error:", err);
    return { success: false, error: err.message, data: [], totalCount: 0 };
  }
}

/**
 * Action: Get daily expenses for logged-in agent with filters and pagination
 */
export async function getAgentDailyExpensesPaginated(params: {
  page: number;
  limit: number;
  startDate?: string;
  endDate?: string;
}) {
  try {
    const user = await getCurrentUser();
    if (!user) return { success: false, error: "غير مصرح بالعملية" };

    let query = supabaseAdmin
      .from("daily_expenses")
      .select("*", { count: "exact" })
      .eq("agent_id", user.id);

    if (params.startDate) {
      query = query.gte("expense_date", params.startDate);
    }
    if (params.endDate) {
      query = query.lte("expense_date", params.endDate);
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
      cash_after_expenses: exp.cash_after_expenses,
      wallets_balances: exp.wallets_balances,
    }));

    return { success: true, data: formattedData, totalCount: count || 0 };
  } catch (err: any) {
    console.error("getAgentDailyExpensesPaginated error:", err);
    return { success: false, error: err.message, data: [], totalCount: 0 };
  }
}

/**
 * Action: Get edit expense requests for logged-in agent with filters and pagination
 */
export async function getAgentEditRequestsPaginated(params: {
  page: number;
  limit: number;
  startDate?: string;
  endDate?: string;
  status?: string;
}) {
  try {
    const user = await getCurrentUser();
    if (!user) return { success: false, error: "غير مصرح بالعملية" };

    const supabase = await createClient();

    let query = supabase
      .from("edit_expense_requests")
      .select(`
        *,
        expense:daily_expenses(expense_date),
        reviewer:profiles!edit_expense_requests_reviewed_by_fkey(full_name)
      `, { count: "exact" })
      .eq("agent_id", user.id);

    if (params.startDate) {
      query = query.gte("created_at", params.startDate);
    }
    if (params.endDate) {
      query = query.lte("created_at", params.endDate + "T23:59:59.999Z");
    }
    if (params.status && params.status !== "all") {
      query = query.eq("status", params.status);
    }

    const { data, count, error } = await query
      .order("created_at", { ascending: false })
      .range((params.page - 1) * params.limit, params.page * params.limit - 1);

    if (error) throw error;

    return { success: true, data: data || [], totalCount: count || 0 };
  } catch (err: any) {
    console.error("getAgentEditRequestsPaginated error:", err);
    return { success: false, error: err.message, data: [], totalCount: 0 };
  }
}

/**
 * Fetches the current custody balance for a specific agent.
 * Primary path: ultra-fast server-side Postgres RPC (`get_agent_custody_balance`) — 0 rows downloaded.
 * Fallback path (if SQL RPC not yet created): parallel `fetchAllRows` with zero 1,000-row cutoff.
 */
export async function getAgentCurrentCustody(agentId: string): Promise<number> {
  try {
    const { data: rpcBalance, error: rpcError } = await supabaseAdmin.rpc(
      "get_agent_custody_balance",
      { p_agent_id: agentId }
    );

    if (!rpcError && rpcBalance !== null && rpcBalance !== undefined) {
      return Number(rpcBalance) || 0;
    }

    // Fallback when RPC function has not been applied in Supabase SQL Editor yet
    const [approvedFunds, expenses, transfers] = await Promise.all([
      fetchAllRows<{ amount_approved: number }>(
        "fund_requests",
        "amount_approved",
        (q) => q.eq("agent_id", agentId).eq("status", "approved")
      ),
      fetchAllRows<any>(
        "daily_expenses",
        "personal_expense, marketing_expenses, marketing_1, marketing_2, marketing_3",
        (q) => q.eq("agent_id", agentId)
      ),
      fetchAllRows<{ amount: number; from_agent_id: string; to_agent_id: string }>(
        "expense_transfers",
        "amount, from_agent_id, to_agent_id",
        (q) => q.or(`from_agent_id.eq.${agentId},to_agent_id.eq.${agentId}`)
      ),
    ]);

    const approvedSum = (approvedFunds || []).reduce(
      (sum, f) => sum + (Number(f.amount_approved) || 0),
      0
    );

    const expensesSum = (expenses || []).reduce((sum, e) => {
      const p = Number(e.personal_expense) || 0;
      let marketingTotal = 0;
      if (
        e.marketing_expenses &&
        typeof e.marketing_expenses === "object" &&
        Object.keys(e.marketing_expenses).length > 0
      ) {
        marketingTotal = Object.values(e.marketing_expenses).reduce(
          (a: number, b: any) => a + (Number(b) || 0),
          0
        );
      } else {
        marketingTotal =
          (Number(e.marketing_1) || 0) +
          (Number(e.marketing_2) || 0) +
          (Number(e.marketing_3) || 0);
      }
      return sum + p + marketingTotal;
    }, 0);

    let sentSum = 0;
    let receivedSum = 0;

    (transfers || []).forEach((t) => {
      if (t.from_agent_id === agentId) {
        sentSum += Number(t.amount) || 0;
      }
      if (t.to_agent_id === agentId) {
        receivedSum += Number(t.amount) || 0;
      }
    });

    return approvedSum + receivedSum - (expensesSum + sentSum);
  } catch (err) {
    console.error("Error calculating current custody for agent:", err);
    return 0;
  }
}

/**
 * Action: Get transfers associated with a daily expense ID
 */
export async function getExpenseTransfers(expenseId: string) {
  try {
    const user = await getCurrentUser();
    if (!user) return { success: false, error: "غير مصرح بالعملية" };

    const { data, error } = await supabaseAdmin
      .from("expense_transfers")
      .select(`
        id,
        amount,
        to_agent_id,
        to_agent:profiles!expense_transfers_to_agent_id_fkey(full_name)
      `)
      .eq("expense_id", expenseId);

    if (error) throw error;
    
    const formatted = (data || []).map((t: any) => ({
      id: t.id,
      amount: t.amount,
      toAgentId: t.to_agent_id,
      toAgentName: t.to_agent?.full_name || "موظف",
    }));

    return { success: true, transfers: formatted };
  } catch (err: any) {
    console.error("getExpenseTransfers error:", err);
    return { success: false, error: err.message, transfers: [] };
  }
}

/**
 * Server Action: Get the latest wallets balances snapshot for the current agent before a specific date
 */
export async function getLatestWalletsBalancesSnapshot(beforeDate?: string) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return { success: false, error: "غير مصرح بالعملية. الرجاء تسجيل الدخول أولاً." };
    }

    let query = supabaseAdmin
      .from("daily_expenses")
      .select("wallets_balances, expense_date")
      .eq("agent_id", user.id)
      .order("expense_date", { ascending: false });

    if (beforeDate) {
      query = query.lt("expense_date", beforeDate);
    }

    const { data, error } = await query.limit(1).maybeSingle();

    if (error) {
      return { success: true, walletsBalances: null };
    }

    if (!data || !data.wallets_balances) {
      return { success: true, walletsBalances: null };
    }

    return { success: true, walletsBalances: data.wallets_balances, date: data.expense_date };
  } catch (err: any) {
    return { success: true, walletsBalances: null };
  }
}

/**
 * Action: Get custody transfers sent to or received by the logged-in agent with filters & pagination
 */
export async function getAgentCustodyTransfersPaginated(params: {
  page: number;
  limit: number;
  startDate?: string;
  endDate?: string;
  transferType?: "all" | "incoming" | "outgoing";
}) {
  try {
    const user = await getCurrentUser();
    if (!user) return { success: false, error: "غير مصرح بالعملية", data: [], totalCount: 0 };

    let query = supabaseAdmin
      .from("expense_transfers")
      .select("*", { count: "exact" });

    if (params.transferType === "incoming") {
      query = query.eq("to_agent_id", user.id);
    } else if (params.transferType === "outgoing") {
      query = query.eq("from_agent_id", user.id);
    } else {
      query = query.or(`from_agent_id.eq.${user.id},to_agent_id.eq.${user.id}`);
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
      console.error("getAgentCustodyTransfersPaginated query error:", error);
      return { success: false, error: error.message, data: [], totalCount: 0 };
    }

    if (!rawTransfers || rawTransfers.length === 0) {
      return { success: true, data: [], totalCount: 0 };
    }

    // Collect all involved agent IDs to fetch their full names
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
      const isIncoming = t.to_agent_id === user.id;

      return {
        id: t.id,
        expense_id: t.expense_id,
        from_agent_id: t.from_agent_id,
        to_agent_id: t.to_agent_id,
        amount: Number(t.amount) || 0,
        created_at: t.created_at,
        is_incoming: isIncoming,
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
    console.error("getAgentCustodyTransfersPaginated unexpected error:", err);
    return { success: false, error: err.message, data: [], totalCount: 0 };
  }
}