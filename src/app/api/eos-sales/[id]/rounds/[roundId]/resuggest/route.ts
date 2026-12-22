import { NextResponse } from "next/server";
import { fail, guard } from "@/lib/eos-sales/api";
import { suggestRound } from "@/lib/eos-sales/suggest";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

// POST /api/eos-sales/:id/rounds/:roundId/resuggest { dryRun?, clearance? (0–0.5) } — suggest this
// round from how each product sold in the round before. Replaces the round's
// suggestions. Advice only: no discount is set.
export async function POST(req: Request, { params }: { params: Promise<{ id: string; roundId: string }> }) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id, roundId } = await params;
  try {
    const { dryRun, clearance } = (await req.json().catch(() => ({}))) as { dryRun?: boolean; clearance?: number };
    return NextResponse.json(await suggestRound(id, roundId, { dryRun: !!dryRun, clearance: clearance == null ? undefined : Number(clearance) }));
  } catch (err) {
    if (err instanceof Error && /Nothing to learn|already started|not found|ends first/i.test(err.message)) return NextResponse.json({ error: err.message }, { status: 409 });
    return fail(err);
  }
}
