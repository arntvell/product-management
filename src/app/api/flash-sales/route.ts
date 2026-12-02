import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/lib/auth/session";
import { fail, guard, parseSale } from "@/lib/flash-sales/api";
import { selectionIsEmpty } from "@/lib/flash-sales/select";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET  /api/flash-sales   — every sale, soonest first, with a count per product state
// POST /api/flash-sales   — create { ...sale, schedule?: boolean }
export async function GET() {
  const denied = await guard("read");
  if (denied) return denied;
  const sales = await prisma.flashSale.findMany({ orderBy: { startsAt: "asc" } });
  const counts = await prisma.flashSaleProduct.groupBy({ by: ["saleId", "state"], _count: true });
  const bySale = new Map<string, Record<string, number>>();
  for (const c of counts) bySale.set(c.saleId, { ...(bySale.get(c.saleId) ?? {}), [c.state]: c._count });
  return NextResponse.json({ sales: sales.map((s) => ({ ...s, counts: bySale.get(s.id) ?? {} })) });
}

export async function POST(req: Request) {
  const denied = await guard("catalog");
  if (denied) return denied;
  try {
    const body = await req.json();
    const input = parseSale(body);
    if (typeof input === "string") return NextResponse.json({ error: input }, { status: 400 });
    const schedule = body.schedule === true;
    if (schedule && selectionIsEmpty(input.selection))
      return NextResponse.json({ error: "Choose some products before scheduling" }, { status: 400 });
    const user = await getSessionUser().catch(() => null);
    const sale = await prisma.flashSale.create({
      data: {
        ...input,
        selection: input.selection as object,
        state: schedule ? "SCHEDULED" : "DRAFT",
        createdBy: user?.email ?? null,
      },
    });
    return NextResponse.json({ sale });
  } catch (err) {
    return fail(err);
  }
}
