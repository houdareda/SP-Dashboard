import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getPayrollOverview } from "@/app/actions/payroll";
import PayrollClient from "./PayrollClient";

export const dynamic = "force-dynamic";

export default async function PayrollPage() {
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

  if (!profile || profile.role !== "admin") {
    redirect("/dashboard?error=unauthorized");
  }

  const res = await getPayrollOverview();
  if (!res.success) {
    return (
      <div className="font-cairo text-right text-rose-400 p-6" dir="rtl">
        {res.error}
      </div>
    );
  }

  return (
    <PayrollClient
      initialSettings={res.settings}
      initialCycles={res.availableCycles}
      initialCycle={res.selectedCycle}
      initialCycleEnd={res.cycleEnd}
      initialRun={res.run}
      initialEntries={res.entries}
    />
  );
}
