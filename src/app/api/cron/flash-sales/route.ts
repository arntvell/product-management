import { NextResponse } from "next/server";
import { fail, guard } from "@/lib/flash-sales/api";
import { runDue } from "@/lib/flash-sales/run";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

// GET /api/cron/flash-sales — end the flash sales that are due, then start
// those that are due. Vercel Cron calls it every 5 minutes with
// `Authorization: Bearer <CRON_SECRET>`, which the proxy treats as an admin
// service call (see /api/cron/stock-arrivals).
export async function GET() {
  const denied = await guard("admin");
  if (denied) return denied;
  try {
    return NextResponse.json({ ok: true, ran: await runDue() });
  } catch (err) {
    return fail(err);
  }
}
