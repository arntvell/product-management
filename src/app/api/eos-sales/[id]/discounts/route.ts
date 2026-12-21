import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard, who } from "@/lib/eos-sales/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/eos-sales/:id/discounts — { roundId, itemIds, percentOff }
//   percentOff 0–90 sets it (0 = full price from this round); null clears the
//   round's own value so the product carries the previous round's.
// One cell or a whole bulk selection: only the named items are written, so two
// people editing different products never overwrite each other.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  try {
    const body = (await req.json()) as { roundId?: string; itemIds?: string[]; percentOff?: number | null };
    const itemIds = [...new Set((body.itemIds ?? []).map(String))];
    if (!body.roundId || !itemIds.length) return NextResponse.json({ error: "roundId and itemIds are required" }, { status: 400 });
    const pct = body.percentOff;
    if (pct != null && (!Number.isInteger(pct) || pct < 0 || pct > 90))
      return NextResponse.json({ error: "Percent off must be a whole number from 0 to 90" }, { status: 400 });
    const round = await prisma.eosRound.findFirst({ where: { id: body.roundId, saleId: id }, include: { sale: { select: { state: true } } } });
    if (!round) return NextResponse.json({ error: "Round not found" }, { status: 404 });
    if (!["DRAFT", "ACTIVE"].includes(round.sale.state)) return NextResponse.json({ error: `Sale is ${round.sale.state.toLowerCase()}` }, { status: 409 });
    if (round.state === "DONE") return NextResponse.json({ error: "That round is over — change the live or a later round" }, { status: 409 });
    const valid = await prisma.eosItem.findMany({ where: { saleId: id, id: { in: itemIds } }, select: { id: true } });
    const ids = valid.map((v) => v.id);
    const by = await who();
    if (pct == null) {
      const r = await prisma.eosDiscount.deleteMany({ where: { roundId: round.id, itemId: { in: ids } } });
      return NextResponse.json({ ok: true, changed: r.count });
    }
    for (let i = 0; i < ids.length; i += 200) {
      await prisma.$transaction(
        ids.slice(i, i + 200).map((itemId) =>
          prisma.eosDiscount.upsert({
            where: { itemId_roundId: { itemId, roundId: round.id } },
            create: { itemId, roundId: round.id, percentOff: pct, updatedBy: by },
            update: { percentOff: pct, updatedBy: by },
          })
        )
      );
    }
    return NextResponse.json({ ok: true, changed: ids.length });
  } catch (err) {
    return fail(err);
  }
}
