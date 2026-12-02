import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard, parseSale } from "@/lib/flash-sales/api";
import { selectionIsEmpty } from "@/lib/flash-sales/select";
import { endSale, startSale } from "@/lib/flash-sales/run";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

// GET    /api/flash-sales/:id   — the sale and, once started, every product with what happened
// PUT    /api/flash-sales/:id   — edit (draft or scheduled only)
// POST   /api/flash-sales/:id   — { action: "schedule" | "unschedule" | "start" | "end" | "cancel" }
// DELETE /api/flash-sales/:id   — drafts and cancelled sales only
export async function GET(_req: Request, { params }: Ctx) {
  const denied = await guard("read");
  if (denied) return denied;
  const { id } = await params;
  const sale = await prisma.flashSale.findUnique({
    where: { id },
    include: { products: { include: { variants: true }, orderBy: { title: "asc" } } },
  });
  if (!sale) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ sale });
}

export async function PUT(req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  try {
    const sale = await prisma.flashSale.findUnique({ where: { id } });
    if (!sale) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!["DRAFT", "SCHEDULED"].includes(sale.state))
      return NextResponse.json({ error: `A ${sale.state.toLowerCase()} sale cannot be edited` }, { status: 409 });
    const body = await req.json();
    const input = parseSale(body);
    if (typeof input === "string") return NextResponse.json({ error: input }, { status: 400 });
    if (sale.state === "SCHEDULED" && selectionIsEmpty(input.selection))
      return NextResponse.json({ error: "A scheduled sale needs products" }, { status: 400 });
    // Guarded on state so an edit cannot land on a sale the cron just started.
    const r = await prisma.flashSale.updateMany({
      where: { id, state: sale.state },
      data: { ...input, selection: input.selection as object },
    });
    if (!r.count) return NextResponse.json({ error: "The sale changed state while you were editing; reload" }, { status: 409 });
    return NextResponse.json({ sale: await prisma.flashSale.findUnique({ where: { id } }) });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  try {
    const { action } = (await req.json()) as { action?: string };
    const sale = await prisma.flashSale.findUnique({ where: { id } });
    if (!sale) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const deadline = Date.now() + 240_000;
    switch (action) {
      case "schedule": {
        if (sale.state !== "DRAFT") return NextResponse.json({ error: `Sale is ${sale.state.toLowerCase()}` }, { status: 409 });
        if (selectionIsEmpty(sale.selection as never)) return NextResponse.json({ error: "Choose some products first" }, { status: 400 });
        await prisma.flashSale.update({ where: { id }, data: { state: "SCHEDULED" } });
        return NextResponse.json({ ok: true, result: "scheduled" });
      }
      case "unschedule": {
        const r = await prisma.flashSale.updateMany({ where: { id, state: "SCHEDULED" }, data: { state: "DRAFT" } });
        return NextResponse.json({ ok: !!r.count, result: r.count ? "back to draft" : "not scheduled" });
      }
      case "start": {
        // Starting early moves the start to now; the end stays where it was.
        if (["DRAFT", "SCHEDULED"].includes(sale.state))
          await prisma.flashSale.update({ where: { id }, data: { startsAt: new Date(), state: "SCHEDULED" } });
        return NextResponse.json({ ok: true, result: await startSale(id, deadline) });
      }
      case "end": {
        await prisma.flashSale.update({ where: { id }, data: { endsAt: new Date() } });
        return NextResponse.json({ ok: true, result: await endSale(id, deadline) });
      }
      case "cancel": {
        const r = await prisma.flashSale.updateMany({ where: { id, state: { in: ["DRAFT", "SCHEDULED"] } }, data: { state: "CANCELLED" } });
        if (!r.count) return NextResponse.json({ error: "Only a sale that has not started can be cancelled — end it instead" }, { status: 409 });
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
  const r = await prisma.flashSale.deleteMany({ where: { id, state: { in: ["DRAFT", "CANCELLED"] } } });
  if (!r.count) return NextResponse.json({ error: "Only drafts and cancelled sales can be deleted" }, { status: 409 });
  return NextResponse.json({ ok: true });
}
