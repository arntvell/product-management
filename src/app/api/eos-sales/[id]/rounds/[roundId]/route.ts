import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard } from "@/lib/eos-sales/api";
import { promoteRounds, syncSale } from "@/lib/eos-sales/run";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string; roundId: string }> };

// PATCH  /api/eos-sales/:id/rounds/:roundId — { name?, startsAt?, storesStartsAt?, suggestMax?, action?: "schedule" | "unschedule" | "start" }
//   startsAt is the online start (and the stores', unless storesStartsAt is set;
//   null clears it back to "with online"). A channel's start can be changed
//   until that channel has started the round.
// DELETE /api/eos-sales/:id/rounds/:roundId — a round that has not gone live (its discounts go with it)
export async function PATCH(req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id, roundId } = await params;
  try {
    const body = (await req.json()) as { name?: string; startsAt?: string | null; storesStartsAt?: string | null; suggestMax?: number | null; action?: string };
    const sale = await prisma.eosSale.findUnique({ where: { id }, include: { rounds: { orderBy: { number: "asc" } } } });
    const round = sale?.rounds.find((r) => r.id === roundId);
    if (!sale || !round) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!["DRAFT", "ACTIVE"].includes(sale.state)) return NextResponse.json({ error: `Sale is ${sale.state.toLowerCase()}` }, { status: 409 });
    const startedOnline = sale.onlineRound != null && sale.onlineRound >= round.number;
    const startedStores = sale.storesRound != null && sale.storesRound >= round.number;
    const notYetLive = round.state === "DRAFT" || round.state === "SCHEDULED";
    const parse = (v: string | null | undefined) => {
      if (v == null || v === "") return null;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? undefined : d;
    };
    const data: { name?: string; startsAt?: Date | null; storesStartsAt?: Date | null; suggestMax?: number | null; state?: "DRAFT" | "SCHEDULED" } = {};
    if (body.name !== undefined) data.name = body.name.trim() || `Round ${round.number}`;
    if (body.suggestMax !== undefined) {
      const m = body.suggestMax == null ? null : Number(body.suggestMax);
      if (m != null && !(Number.isInteger(m) && m % 5 === 0 && m >= 5 && m <= 90)) return NextResponse.json({ error: "Max suggested discount must be 5–90 in steps of 5" }, { status: 400 });
      data.suggestMax = m;
    }
    if (body.startsAt !== undefined) {
      if (startedOnline) return NextResponse.json({ error: "This round has already started online" }, { status: 409 });
      const d = parse(body.startsAt);
      if (d === undefined) return NextResponse.json({ error: "Online start is not a date" }, { status: 400 });
      data.startsAt = d;
    }
    if (body.storesStartsAt !== undefined) {
      if (startedStores) return NextResponse.json({ error: "This round has already started in the stores" }, { status: 409 });
      const d = parse(body.storesStartsAt);
      if (d === undefined) return NextResponse.json({ error: "Store start is not a date" }, { status: 400 });
      data.storesStartsAt = d;
    }
    const startsAt = data.startsAt !== undefined ? data.startsAt : round.startsAt;
    const storesStartsAt = data.storesStartsAt !== undefined ? data.storesStartsAt : round.storesStartsAt;
    /** Each channel's starts must run in round order, all before the sale ends. */
    const checkSchedulable = () => {
      if (!sale.endsAt) return "Set when the sale ends before scheduling a round";
      if (!startsAt) return "Give the round a start";
      const others = sale.rounds.filter((r) => r.id !== round.id && r.state !== "DRAFT");
      const chans: [string, (r: { startsAt: Date | null; storesStartsAt: Date | null }) => Date | null, Date][] = [
        ["online", (r) => r.startsAt, startsAt],
        ["in the stores", (r) => r.storesStartsAt ?? r.startsAt, storesStartsAt ?? startsAt],
      ];
      for (const [label, at, mine] of chans) {
        if (mine >= sale.endsAt) return `The round must start ${label} before the sale ends`;
        for (const r of others) {
          const t = at(r);
          if (!t) continue;
          if (r.number < round.number && t >= mine) return `Round ${round.number} must start ${label} after round ${r.number}`;
          if (r.number > round.number && t <= mine) return `Round ${round.number} must start ${label} before round ${r.number}`;
        }
      }
      return null;
    };
    if (body.action === "schedule" || body.action === "start") {
      if (!notYetLive) return NextResponse.json({ error: "This round has already gone live" }, { status: 409 });
      if (body.action === "start") {
        // Now, in both channels.
        data.startsAt = new Date();
        data.storesStartsAt = null;
      }
      const why = body.action === "start" ? (!sale.endsAt ? "Set when the sale ends first" : null) : checkSchedulable();
      if (why) return NextResponse.json({ error: why }, { status: 400 });
      data.state = "SCHEDULED";
    } else if (body.action === "unschedule") {
      if (round.state !== "SCHEDULED") return NextResponse.json({ error: "Not scheduled" }, { status: 409 });
      data.state = "DRAFT";
    } else if (round.state !== "DRAFT" && (data.startsAt !== undefined || data.storesStartsAt !== undefined)) {
      const why = checkSchedulable();
      if (why) return NextResponse.json({ error: why }, { status: 400 });
    }
    const updated = await prisma.eosRound.update({ where: { id: roundId }, data });
    if (data.state === "SCHEDULED" && sale.state === "DRAFT") await prisma.eosSale.update({ where: { id }, data: { state: "ACTIVE" } });
    let result: string | undefined;
    if (body.action === "start") {
      await promoteRounds(id);
      result = await syncSale(id, Date.now() + 240_000);
    } else if (round.state !== "DRAFT" && (data.startsAt !== undefined || data.storesStartsAt !== undefined)) {
      // A start moved into the past takes effect with the next cron run.
      await promoteRounds(id);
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
