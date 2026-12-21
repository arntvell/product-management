import { NextResponse } from "next/server";
import { fail, guard } from "@/lib/eos-sales/api";
import { runDueEos } from "@/lib/eos-sales/run";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

// GET /api/cron/eos-sales — end the end-of-season sales that are due, put due
// rounds live, and sync any sale that asks for it. Vercel Cron, every 5 minutes.
export async function GET() {
  const denied = await guard("admin");
  if (denied) return denied;
  try {
    return NextResponse.json({ ok: true, ran: await runDueEos() });
  } catch (err) {
    return fail(err);
  }
}
