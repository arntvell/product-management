import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard } from "@/lib/eos-sales/api";
import { resolveManual } from "@/lib/eos-sales/eligible";
import { refreshItems } from "@/lib/eos-sales/items";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

// POST  /api/eos-sales/:id/items — add by SKU { skus } (colourway or size SKUs).
//       Vintage, samples and imperfects are refused whatever is pasted.
// PATCH /api/eos-sales/:id/items — { itemIds, excluded?, consider? } take off / put back on
//       the sale, and mark / unmark "to consider" (a shared shortlist)
export async function POST(req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  try {
    const { skus } = (await req.json()) as { skus?: string[] | string };
    const list = Array.isArray(skus) ? skus : String(skus ?? "").split(/[\s,;]+/);
    const sale = await prisma.eosSale.findUnique({ where: { id } });
    if (!sale) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!["DRAFT", "ACTIVE"].includes(sale.state)) return NextResponse.json({ error: `Sale is ${sale.state.toLowerCase()}` }, { status: 409 });
    const { ids, refused } = await resolveManual(list);
    if (!ids.length) return NextResponse.json({ ok: false, added: 0, refused });
    const before = new Set((await prisma.eosItem.findMany({ where: { saleId: id }, select: { colorwayId: true } })).map((r) => r.colorwayId));
    const fresh = ids.filter((x) => !before.has(x));
    const r = await refreshItems(id, { extraIds: fresh });
    // Already-eligible products came in as "stores"/"sale-tag"; only the rest are manual.
    await prisma.eosItem.updateMany({ where: { saleId: id, colorwayId: { in: ids } }, data: { excluded: false } });
    return NextResponse.json({ ok: true, added: r.added, alreadyOn: ids.length - fresh.length, refused });
  } catch (err) {
    return fail(err);
  }
}

export async function PATCH(req: Request, { params }: Ctx) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  try {
    const { itemIds, excluded, consider } = (await req.json()) as { itemIds?: string[]; excluded?: boolean; consider?: boolean };
    const data = {
      ...(typeof excluded === "boolean" ? { excluded } : {}),
      ...(typeof consider === "boolean" ? { consider } : {}),
    };
    if (!itemIds?.length || !Object.keys(data).length) return NextResponse.json({ error: "itemIds and excluded or consider are required" }, { status: 400 });
    const r = await prisma.eosItem.updateMany({ where: { saleId: id, id: { in: itemIds } }, data });
    return NextResponse.json({ ok: true, changed: r.count });
  } catch (err) {
    return fail(err);
  }
}
