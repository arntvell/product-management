import { NextResponse } from "next/server";
import { authenticatePartner, logPartnerCall } from "@/lib/partner/auth";
import { PartnerRequestError } from "@/lib/partner/external-products";
import { getSizeSystems } from "@/lib/partner/size-systems";
import { createPartnerSizeSystem } from "@/lib/partner/size-system-create";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/partner/v1/size-systems?colorway_sku=… | ?brand=<origio_brand_id|name>
//
// Partner token with `size-systems:read`. By colourway: the systems add-size and
// colorway-sizes would draw its sizes from, plus the sizes it has. `in_use` means a variant of a brand defaulting to the system holds the label. By brand: its
// default system. An unknown colourway or brand is a 200 with `systems: []` and
// an `error`; only a call naming neither is a 400. See lib/partner/size-systems.ts.
export async function GET(req: Request) {
  const started = Date.now();
  const auth = await authenticatePartner(req, "size-systems:read");
  if ("response" in auth) return auth.response;
  const tokenName = auth.partner.name;
  const url = new URL(req.url);
  try {
    const r = await getSizeSystems({ colorway_sku: url.searchParams.get("colorway_sku"), brand: url.searchParams.get("brand") });
    await logPartnerCall({ tokenName, req, status: 200, started, items: r.systems.length, ok: r.systems.length, error: r.error });
    return NextResponse.json(r);
  } catch (err) {
    const status = err instanceof PartnerRequestError ? 400 : 500;
    const error = err instanceof Error ? err.message : String(err);
    await logPartnerCall({ tokenName, req, status, started, error });
    return NextResponse.json({ error }, { status });
  }
}

// POST /api/partner/v1/size-systems — Loom's Buying planner, for a new brand.
//
//   { dry_run, loom_key?, name, kind?: ONE_D | TWO_D | ONE_SIZE, note?,
//     sizes: ["39", "40", …] | [{ label?, dim1?, dim2? }], brand?: name | { loom_brand_id?, name } }
//
// Partner token with `size-systems:write`. Creates a NEW system (tokens derived,
// never sent) and, with brand, makes it the default of a brand that has none. A
// rule refusal (name taken, duplicate size, a brand that already has a default)
// is a 200 with ok:false and an `error`; a malformed body is a 400. See
// lib/partner/size-system-create.ts.
export async function POST(req: Request) {
  const started = Date.now();
  const auth = await authenticatePartner(req, "size-systems:write");
  if ("response" in auth) return auth.response;
  const tokenName = auth.partner.name;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    await logPartnerCall({ tokenName, req, status: 400, started, error: "body is not JSON" });
    return NextResponse.json({ error: "body is not JSON" }, { status: 400 });
  }
  try {
    const { dryRun, ...r } = await createPartnerSizeSystem(body);
    await logPartnerCall({ tokenName, req, status: 200, started, items: 1, ok: r.ok ? 1 : 0, dryRun, error: r.error });
    return NextResponse.json(r);
  } catch (err) {
    const status = err instanceof PartnerRequestError ? 400 : 500;
    const error = err instanceof Error ? err.message : String(err);
    await logPartnerCall({ tokenName, req, status, started, error });
    return NextResponse.json({ error }, { status });
  }
}
