import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import DashboardShell from "@/components/DashboardShell";
import { extractCleanSheetUrls, filterSystemsForAgent } from "@/lib/systemAssignmentUtils";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  // Fetch logged in user profile details with supabaseAdmin as a fallback to avoid RLS block
  let profile: any = null;
  const { data: userProfile, error: profileError } = await supabase
    .from("profiles")
    .select("full_name, role, is_active, sys1_url, sys2_url, sys3_url, sys4_url, sheet_urls")
    .eq("id", user.id)
    .single();

  if (profileError || !userProfile) {
    console.warn("User client failed to fetch profile, trying admin client fallback:", profileError?.message);
    const { data: adminProfile } = await supabaseAdmin
      .from("profiles")
      .select("full_name, role, is_active, sys1_url, sys2_url, sys3_url, sys4_url, sheet_urls")
      .eq("id", user.id)
      .single();
    if (adminProfile) {
      profile = adminProfile;
    }
  } else {
    profile = userProfile;
  }

  if (!profile) {
    redirect("/login?error=profile_not_found");
  }

  if (profile.is_active === false) {
    redirect("/login?error=deactivated");
  }

  // Fetch active marketing systems for dynamic sheets in sidebar
  const { data: systemsData } = await supabaseAdmin
    .from("marketing_systems")
    .select("id, name, order_index")
    .eq("is_active", true)
    .order("order_index", { ascending: true });

  const allSystems = systemsData || [];
  const marketingSystems =
    profile.role === "agent" || profile.role === "senioragent"
      ? filterSystemsForAgent(allSystems, profile.sheet_urls)
      : allSystems;
  const cleanSheetUrls = extractCleanSheetUrls(profile.sheet_urls);

  return (
    <DashboardShell
      userId={user.id}
      userEmail={user.email || undefined}
      fullName={profile.full_name || undefined}
      role={profile.role || undefined}
      sys1Url={profile.sys1_url || undefined}
      sys2Url={profile.sys2_url || undefined}
      sys3Url={profile.sys3_url || undefined}
      sys4Url={profile.sys4_url || undefined}
      marketingSystems={marketingSystems}
      sheetUrls={cleanSheetUrls}
    >
      {children}
    </DashboardShell>
  );
}

