import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getDeductionsOverview } from "@/app/actions/penalties";
import DeductionsClient from "./DeductionsClient";

export const dynamic = "force-dynamic";

export default async function DeductionsPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) redirect("/login");

  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();

  if (!profile || (profile.role !== "admin" && profile.role !== "senioragent")) {
    redirect("/dashboard?error=unauthorized");
  }

  const res = await getDeductionsOverview();
  if (!res.success) {
    return (
      <div className="font-cairo text-right text-rose-400 p-6" dir="rtl">
        {res.error}
      </div>
    );
  }

  return (
    <DeductionsClient
      isAdmin={profile.role === "admin"}
      cycles={res.cycles}
      initialCycle={res.selectedCycle}
      initialCycleEnd={res.cycleEnd}
      initialIsCycleLocked={res.isCycleLocked}
      initialAgents={res.agents}
    />
  );
}
