import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard, loadSaleDetail, parseSettings } from "@/lib/eos-sales/api";
import { endSale, promoteRounds, pushTags, syncSale } from "@/lib/eos-sales/run";
import { refreshSales } from "@/lib/eos-sales/items";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

// GET    /api/eos-sales/:id   — the sale, its rounds and the whole set-list
// PATCH  /api/eos-sales/:id   — settings { name, endsAt, channels, rounding, tagsAdd }
// POST   /api/eos-sales/:id   — { action: "push" | "end" | "cancel" | "tags", mode?: "sync" | "remove", dryRun? }
// DELETE /api/eos-sales/:id   — drafts and cancelled sales only
export async function GET(_req: Request, { params }: Ctx) {
  const denied = await guard("read");
  if (denied) return denied;
  const { id } = await params;
  const detail = await loadSaleDetail(id);
  if (!detail) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(detail);
}

export async function PATCH(req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  try {
    const sale = await prisma.eosSale.findUnique({ where: { id } });
    if (!sale) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!["DRAFT", "ACTIVE"].includes(sale.state))
      return NextResponse.json({ error: `A ${sale.state.toLowerCase()} sale cannot be edited` }, { status: 409 });
    const input = parseSettings((await req.json()) as Record<string, unknown>);
    if (typeof input === "string") return NextResponse.json({ error: input }, { status: 400 });
    if (sale.state === "ACTIVE" && "endsAt" in input && input.endsAt == null)
      return NextResponse.json({ error: "A running sale needs an end" }, { status: 400 });
    if (sale.state === "ACTIVE" && ("channels" in input || "rounding" in input) && sale.sitooPricelistId)
      return NextResponse.json({ error: "Channels and rounding are fixed once prices have been pushed" }, { status: 409 });
    const updated = await prisma.eosSale.update({ where: { id }, data: input });
    if ("salesDays" in input && input.salesDays !== sale.salesDays) await refreshSales(id);
    // The till's backstop end follows the sale's end.
    if ("endsAt" in input && updated.sitooVoucherId && updated.endsAt) {
      const { updateVoucher } = await import("@/lib/sitoo/client");
      await updateVoucher(updated.sitooVoucherId, { dateend: Math.floor(updated.endsAt.getTime() / 1000) }).catch(() => null);
    }
    return NextResponse.json({ sale: updated });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  try {
    const { action, mode, dryRun } = (await req.json()) as { action?: string; mode?: string; dryRun?: boolean };
    const sale = await prisma.eosSale.findUnique({ where: { id }, include: { rounds: true } });
    if (!sale) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const deadline = Date.now() + 240_000;
    switch (action) {
      case "push": {
        if (sale.state !== "ACTIVE") return NextResponse.json({ error: "Schedule a round first" }, { status: 409 });
        await promoteRounds(id);
        await prisma.eosSale.update({ where: { id }, data: { syncRequested: true } });
        return NextResponse.json({ ok: true, result: await syncSale(id, deadline) });
      }
      case "end": {
        if (!["ACTIVE", "ENDING"].includes(sale.state)) return NextResponse.json({ error: `Sale is ${sale.state.toLowerCase()}` }, { status: 409 });
        await prisma.eosSale.update({ where: { id }, data: { endsAt: new Date() } });
        return NextResponse.json({ ok: true, result: await endSale(id, deadline) });
      }
      case "tags": {
        // Tags ahead of prices, for merchandising the webshop before launch.
        if (!["DRAFT", "ACTIVE"].includes(sale.state)) return NextResponse.json({ error: `Sale is ${sale.state.toLowerCase()}` }, { status: 409 });
        const r = await pushTags(id, { mode: mode === "remove" ? "remove" : "sync", dryRun: !!dryRun, deadline });
        return NextResponse.json({ ok: true, ...r });
      }
      case "cancel": {
        const pushed = sale.rounds.some((r) => r.state === "LIVE" || r.state === "DONE");
        if (pushed || !["DRAFT", "ACTIVE"].includes(sale.state))
          return NextResponse.json({ error: "Prices have been pushed — end the sale instead" }, { status: 409 });
        const tagged = await prisma.eosItem.count({ where: { saleId: id, NOT: { tagsAdded: { isEmpty: true } } } });
        if (tagged) return NextResponse.json({ error: `${tagged} product(s) carry this sale's tags online — use Remove tags first` }, { status: 409 });
        await prisma.$transaction([
          prisma.eosRound.updateMany({ where: { saleId: id, state: "SCHEDULED" }, data: { state: "DRAFT" } }),
          prisma.eosSale.update({ where: { id }, data: { state: "CANCELLED" } }),
        ]);
        return NextResponse.json({ ok: true, result: "cancelled" });
      }
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(_req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  const tagged = await prisma.eosItem.count({ where: { saleId: id, NOT: { tagsAdded: { isEmpty: true } } } });
  if (tagged) return NextResponse.json({ error: `${tagged} product(s) carry this sale's tags online — use Remove tags first` }, { status: 409 });
  const r = await prisma.eosSale.deleteMany({ where: { id, state: { in: ["DRAFT", "CANCELLED"] } } });
  if (!r.count) return NextResponse.json({ error: "Only drafts and cancelled sales can be deleted" }, { status: 409 });
  return NextResponse.json({ ok: true });
}
