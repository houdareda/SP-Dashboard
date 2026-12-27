import React from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import {
  getAgentFundRequestsPaginated,
  getAgentDailyExpensesPaginated,
  getAgentEditRequestsPaginated,
  getAgentCustodyTransfersPaginated,
} from "@/app/actions/operations";
import { getMarketingSystems } from "@/app/actions/marketingSystems";
import { filterSystemsForAgent } from "@/lib/systemAssignmentUtils";
import LogsClient from "./LogsClient";

export const dynamic = "force-dynamic";

export default async function LogsPage() {
  const supabase = await createClient();

  // 1. Verify user authentication status
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  // 2. Fetch logged-in profile details and check roles (agent or senioragent)
  let profile: any = null;
  const { data: userProfile, error: profileError } = await supabase
    .from("profiles")
    .select("role, sheet_urls")
    .eq("id", user.id)
    .single();

  if (profileError || !userProfile) {
    const { data: adminProfile } = await supabaseAdmin
      .from("profiles")
      .select("role, sheet_urls")
      .eq("id", user.id)
      .single();
    profile = adminProfile;
  } else {
    profile = userProfile;
  }

  if (!profile || (profile.role !== "agent" && profile.role !== "senioragent")) {
    redirect("/dashboard?error=unauthorized");
  }

  // 3. Fetch initial paginated data and marketing systems
  const [fundRes, expenseRes, editRes, transferRes, allMarketingSystems] = await Promise.all([
    getAgentFundRequestsPaginated({ page: 1, limit: 20 }),
    getAgentDailyExpensesPaginated({ page: 1, limit: 20 }),
    getAgentEditRequestsPaginated({ page: 1, limit: 20 }),
    getAgentCustodyTransfersPaginated({ page: 1, limit: 20 }),
    getMarketingSystems(),
  ]);

  const marketingSystems = filterSystemsForAgent(allMarketingSystems, profile.sheet_urls);

  return (
    <LogsClient
      initialFundRequests={fundRes.success && fundRes.data ? fundRes.data : []}
      initialFundCount={fundRes.success && fundRes.totalCount !== undefined ? fundRes.totalCount : 0}
      initialDailyExpenses={expenseRes.success && expenseRes.data ? expenseRes.data : []}
      initialExpenseCount={expenseRes.success && expenseRes.totalCount !== undefined ? expenseRes.totalCount : 0}
      initialEditRequests={editRes.success && editRes.data ? editRes.data : []}
      initialEditCount={editRes.success && editRes.totalCount !== undefined ? editRes.totalCount : 0}
      initialCustodyTransfers={transferRes.success && transferRes.data ? transferRes.data : []}
      initialTransferCount={transferRes.success && transferRes.totalCount !== undefined ? transferRes.totalCount : 0}
      marketingSystems={marketingSystems}
      allMarketingSystems={allMarketingSystems}
    />
  );
}
