import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard } from "@/lib/eos-sales/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/eos-sales/:id/rounds — add the next round { name?, startsAt? }. No limit.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  try {
    const body = (await req.json().catch(() => ({}))) as { name?: string; startsAt?: string };
    const sale = await prisma.eosSale.findUnique({ where: { id }, include: { rounds: { select: { number: true } } } });
    if (!sale) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!["DRAFT", "ACTIVE"].includes(sale.state)) return NextResponse.json({ error: `Sale is ${sale.state.toLowerCase()}` }, { status: 409 });
    const number = Math.max(0, ...sale.rounds.map((r) => r.number)) + 1;
    const startsAt = body.startsAt ? new Date(body.startsAt) : null;
    if (startsAt && Number.isNaN(startsAt.getTime())) return NextResponse.json({ error: "Start is not a date" }, { status: 400 });
    const round = await prisma.eosRound.create({ data: { saleId: id, number, name: body.name?.trim() || `Round ${number}`, startsAt } });
    return NextResponse.json({ round });
  } catch (err) {
    return fail(err);
  }
}
