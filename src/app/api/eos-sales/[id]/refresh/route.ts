import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard } from "@/lib/eos-sales/api";
import { refreshItems } from "@/lib/eos-sales/items";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

// POST /api/eos-sales/:id/refresh — add newly eligible products and update
// stock, sales, price and image on the rest. Discounts are never touched.
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guard("catalog");
  if (denied) return denied;
  const { id } = await params;
  try {
    const sale = await prisma.eosSale.findUnique({ where: { id } });
    if (!sale) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!["DRAFT", "ACTIVE"].includes(sale.state)) return NextResponse.json({ error: `Sale is ${sale.state.toLowerCase()}` }, { status: 409 });
    return NextResponse.json({ ok: true, ...(await refreshItems(id)) });
  } catch (err) {
    return fail(err);
  }
}
