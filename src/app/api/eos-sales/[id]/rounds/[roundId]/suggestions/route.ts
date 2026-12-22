import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard, who } from "@/lib/eos-sales/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/eos-sales/:id/rounds/:roundId/suggestions — { itemIds }
// Accept the model's suggestion for these products in this round: each one
// becomes the round's discount, set in the name of the person accepting.
// Products without a suggestion (or whose suggestion is "none") are skipped.
// Nothing reaches the shops from here; the round's push does that, as for any edit.
export async function POST(req: Request, { params }: { params: Promise<{ id: string; roundId: string }> }) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id, roundId } = await params;
  try {
    const body = (await req.json()) as { itemIds?: string[] };
    const itemIds = [...new Set((body.itemIds ?? []).map(String))];
    if (!itemIds.length) return NextResponse.json({ error: "itemIds are required" }, { status: 400 });
    const round = await prisma.eosRound.findFirst({ where: { id: roundId, saleId: id }, include: { sale: { select: { state: true } } } });
    if (!round) return NextResponse.json({ error: "Round not found" }, { status: 404 });
    if (!["DRAFT", "ACTIVE"].includes(round.sale.state)) return NextResponse.json({ error: `Sale is ${round.sale.state.toLowerCase()}` }, { status: 409 });
    if (round.state === "DONE") return NextResponse.json({ error: "That round is over — change the live or a later round" }, { status: 409 });
    const sug = await prisma.eosSuggestion.findMany({
      where: { roundId, percentOff: { not: null }, itemId: { in: itemIds }, item: { saleId: id, excluded: false } },
      select: { itemId: true, percentOff: true },
    });
    const by = await who();
    for (let i = 0; i < sug.length; i += 200) {
      await prisma.$transaction(
        sug.slice(i, i + 200).map((s) =>
          prisma.eosDiscount.upsert({
            where: { itemId_roundId: { itemId: s.itemId, roundId } },
            create: { itemId: s.itemId, roundId, percentOff: s.percentOff!, updatedBy: by },
            update: { percentOff: s.percentOff!, updatedBy: by },
          })
        )
      );
    }
    return NextResponse.json({ ok: true, accepted: sug.length, skipped: itemIds.length - sug.length });
  } catch (err) {
    return fail(err);
  }
}
