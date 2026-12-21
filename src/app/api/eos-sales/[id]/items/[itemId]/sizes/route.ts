import { NextResponse } from "next/server";
import { fail, guard } from "@/lib/eos-sales/api";
import { itemSizes } from "@/lib/eos-sales/sizes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/eos-sales/:id/items/:itemId/sizes — one product's sizes, read live.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  const denied = await guard("read");
  if (denied) return denied;
  const { id, itemId } = await params;
  try {
    const r = await itemSizes(id, itemId);
    if (!r) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(r);
  } catch (err) {
    return fail(err);
  }
}
