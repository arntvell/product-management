import { NextResponse } from "next/server";
import { authenticatePartner, logPartnerCall } from "@/lib/partner/auth";
import { PartnerRequestError } from "@/lib/partner/external-products";
import { setPartnerBrandDefault } from "@/lib/partner/size-system-create";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/partner/v1/size-systems/{id}/default-for-brand — Loom's Buying planner.
//
//   { dry_run, loom_key?, brand: name | { loom_brand_id?, name } }
//
// Partner token with `size-systems:write`. Makes the system the default of a
// brand that has NONE (a brand Loom just created, say). Moving a brand off its
// default is refused with a 200, ok:false and an `error`, and stays in Origio.
// See lib/partner/size-system-create.ts.
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const started = Date.now();
  const auth = await authenticatePartner(req, "size-systems:write");
  if ("response" in auth) return auth.response;
  const tokenName = auth.partner.name;
  const { id } = await ctx.params;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    await logPartnerCall({ tokenName, req, status: 400, started, error: "body is not JSON" });
    return NextResponse.json({ error: "body is not JSON" }, { status: 400 });
  }
  try {
    const { dryRun, ...r } = await setPartnerBrandDefault(id, body);
    await logPartnerCall({ tokenName, req, status: 200, started, items: 1, ok: r.ok ? 1 : 0, dryRun, error: r.error });
    return NextResponse.json(r);
  } catch (err) {
    const status = err instanceof PartnerRequestError ? 400 : 500;
    const error = err instanceof Error ? err.message : String(err);
    await logPartnerCall({ tokenName, req, status, started, error });
    return NextResponse.json({ error }, { status });
  }
}
