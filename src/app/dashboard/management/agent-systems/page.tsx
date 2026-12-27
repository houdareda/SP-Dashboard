import React from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getAgentsSystemsAssignments } from "@/app/actions/marketingSystems";
import AgentSystemsClient from "./AgentSystemsClient";

export const dynamic = "force-dynamic";

export default async function AgentSystemsManagementPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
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
    redirect("/dashboard?error=unauthorized");
  }

  const res = await getAgentsSystemsAssignments();

  if (!res.success) {
    return (
      <div className="p-6 font-cairo text-right text-red-400" dir="rtl">
        {res.error || "فشل تحميل بيانات تخصيص الأنظمة."}
      </div>
    );
  }

  return (
    <AgentSystemsClient
      initialSystems={res.systems}
      initialAgents={res.agents}
      viewerRole={profile.role}
      period={res.period}
    />
  );
}
