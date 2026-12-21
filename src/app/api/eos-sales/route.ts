import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fail, guard, parseSettings, who } from "@/lib/eos-sales/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET  /api/eos-sales   — every end-of-season sale, newest first, with counts
// POST /api/eos-sales   — create { name, endsAt?, channels?, rounding?, tagsAdd? } with round 1
export async function GET() {
  const denied = await guard("read");
  if (denied) return denied;
  const sales = await prisma.eosSale.findMany({
    orderBy: { createdAt: "desc" },
    include: { rounds: { orderBy: { number: "asc" } }, _count: { select: { items: true } } },
  });
  return NextResponse.json({ sales });
}

export async function POST(req: Request) {
  const denied = await guard("catalog");
  if (denied) return denied;
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const input = parseSettings({ channels: ["SHOPIFY", "SITOO"], tagsAdd: ["SALE"], ...body });
    if (typeof input === "string") return NextResponse.json({ error: input }, { status: 400 });
    if (!input.name) return NextResponse.json({ error: "A name is required" }, { status: 400 });
    const sale = await prisma.eosSale.create({
      data: {
        ...(input as { name: string }),
        createdBy: await who(),
        rounds: { create: { number: 1, name: "Round 1" } },
      },
    });
    return NextResponse.json({ sale });
  } catch (err) {
    return fail(err);
  }
}
