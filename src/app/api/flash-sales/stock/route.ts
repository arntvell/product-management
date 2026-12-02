import { NextResponse } from "next/server";
import { fail, guard } from "@/lib/flash-sales/api";
import { stockCandidates } from "@/lib/flash-sales/stock";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

// GET /api/flash-sales/stock?season=FW26 — products live online and in the stores, most stock first
export async function GET(req: Request) {
  const denied = await guard("read");
  if (denied) return denied;
  try {
    const season = new URL(req.url).searchParams.get("season") ?? undefined;
    return NextResponse.json(await stockCandidates(season));
  } catch (err) {
    return fail(err);
  }
}
