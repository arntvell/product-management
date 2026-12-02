import { NextResponse } from "next/server";
import { fail, guard, parseSale } from "@/lib/flash-sales/api";
import { planFlashSale, selectionIsEmpty } from "@/lib/flash-sales/select";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

// POST /api/flash-sales/preview — what a sale would do right now. Reads only.
export async function POST(req: Request) {
  const denied = await guard("catalog");
  if (denied) return denied;
  try {
    const body = await req.json();
    const input = parseSale(body);
    if (typeof input === "string") return NextResponse.json({ error: input }, { status: 400 });
    if (selectionIsEmpty(input.selection)) return NextResponse.json({ error: "Choose some products" }, { status: 400 });
    const plan = await planFlashSale(input);
    // Other sales whose window overlaps this one. A product in both is marked
    // down by whichever starts first; the other skips it online, and in the
    // stores the lower price wins.
    const overlapping = await prisma.flashSale.findMany({
      where: {
        id: body.id ? { not: String(body.id) } : undefined,
        state: { in: ["SCHEDULED", "STARTING", "LIVE"] },
        startsAt: { lt: input.endsAt },
        endsAt: { gt: input.startsAt },
      },
      select: { id: true, name: true, startsAt: true, endsAt: true },
    });
    return NextResponse.json({ plan, overlapping });
  } catch (err) {
    return fail(err);
  }
}
