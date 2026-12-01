import { runLateExpenseCheck } from "@/lib/latePenaltyService";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Called by Vercel Cron (see vercel.json). Vercel sends `Authorization: Bearer <CRON_SECRET>`.
 * The job itself ignores runs before 03:00 Cairo time and is idempotent, so it is
 * scheduled twice (00:00 and 01:00 UTC) to cover Egypt's daylight-saving shifts.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return Response.json({ error: "CRON_SECRET is not configured." }, { status: 500 });
  }
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runLateExpenseCheck();
    return Response.json({ ok: true, ...result });
  } catch (err: any) {
    console.error("late-expenses cron failed:", err);
    return Response.json({ ok: false, error: err?.message || "Unexpected error" }, { status: 500 });
  }
}
