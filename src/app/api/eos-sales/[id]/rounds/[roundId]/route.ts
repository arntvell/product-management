import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard } from "@/lib/eos-sales/api";
import { promoteRounds, syncSale } from "@/lib/eos-sales/run";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string; roundId: string }> };

// PATCH  /api/eos-sales/:id/rounds/:roundId — { name?, startsAt?, action?: "schedule" | "unschedule" | "start" }
// DELETE /api/eos-sales/:id/rounds/:roundId — a round that has not gone live (its discounts go with it)
export async function PATCH(req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id, roundId } = await params;
  try {
    const body = (await req.json()) as { name?: string; startsAt?: string | null; action?: string };
    const sale = await prisma.eosSale.findUnique({ where: { id }, include: { rounds: { orderBy: { number: "asc" } } } });
    const round = sale?.rounds.find((r) => r.id === roundId);
    if (!sale || !round) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!["DRAFT", "ACTIVE"].includes(sale.state)) return NextResponse.json({ error: `Sale is ${sale.state.toLowerCase()}` }, { status: 409 });
    const notYetLive = round.state === "DRAFT" || round.state === "SCHEDULED";
    const data: { name?: string; startsAt?: Date | null; state?: "DRAFT" | "SCHEDULED" } = {};
    if (body.name !== undefined) data.name = body.name.trim() || `Round ${round.number}`;
    if (body.startsAt !== undefined) {
      if (!notYetLive) return NextResponse.json({ error: "This round has already gone live" }, { status: 409 });
      const d = body.startsAt ? new Date(body.startsAt) : null;
      if (d && Number.isNaN(d.getTime())) return NextResponse.json({ error: "Start is not a date" }, { status: 400 });
      data.startsAt = d;
    }
    const startsAt = data.startsAt !== undefined ? data.startsAt : round.startsAt;
    const checkSchedulable = () => {
      if (!sale.endsAt) return "Set when the sale ends before scheduling a round";
      if (!startsAt) return "Give the round a start";
      if (startsAt >= sale.endsAt) return "The round must start before the sale ends";
      const earlier = sale.rounds.filter((r) => r.number < round.number && r.startsAt);
      const later = sale.rounds.filter((r) => r.number > round.number && r.startsAt && r.state !== "DRAFT");
      if (earlier.some((r) => r.startsAt! >= startsAt)) return "A round must start after the rounds before it";
      if (later.some((r) => r.startsAt! <= startsAt)) return "A round must start before the scheduled rounds after it";
      return null;
    };
    if (body.action === "schedule" || body.action === "start") {
      if (!notYetLive) return NextResponse.json({ error: "This round has already gone live" }, { status: 409 });
      if (body.action === "start") data.startsAt = new Date();
      const why = body.action === "start" ? (!sale.endsAt ? "Set when the sale ends first" : null) : checkSchedulable();
      if (why) return NextResponse.json({ error: why }, { status: 400 });
      data.state = "SCHEDULED";
    } else if (body.action === "unschedule") {
      if (round.state !== "SCHEDULED") return NextResponse.json({ error: "Not scheduled" }, { status: 409 });
      data.state = "DRAFT";
    } else if (round.state === "SCHEDULED" && data.startsAt !== undefined) {
      const why = checkSchedulable();
      if (why) return NextResponse.json({ error: why }, { status: 400 });
    }
    const updated = await prisma.eosRound.update({ where: { id: roundId }, data });
    if (data.state === "SCHEDULED" && sale.state === "DRAFT") await prisma.eosSale.update({ where: { id }, data: { state: "ACTIVE" } });
    let result: string | undefined;
    if (body.action === "start") {
      await promoteRounds(id);
      result = await syncSale(id, Date.now() + 240_000);
    }
    return NextResponse.json({ round: updated, result });
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(_req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id, roundId } = await params;
  const r = await prisma.eosRound.deleteMany({ where: { id: roundId, saleId: id, state: { in: ["DRAFT", "SCHEDULED"] } } });
  if (!r.count) return NextResponse.json({ error: "Only a round that has not gone live can be deleted" }, { status: 409 });
  return NextResponse.json({ ok: true });
}
