// Shared request handling and the set-list read for the end-of-season routes.
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/lib/auth/session";
export { guard, fail } from "@/lib/flash-sales/api";
import { effectivePercent } from "./discounts";
import { pendingItems } from "./run";

export async function who(): Promise<string | null> {
  const u = await getSessionUser().catch(() => null);
  return u?.email ?? null;
}

const tagList = (v: unknown) =>
  [...new Set((Array.isArray(v) ? v : String(v ?? "").split(",")).map((t) => String(t).trim()).filter(Boolean))];

/** Sale settings from a body. Only the keys present are returned. */
export function parseSettings(body: Record<string, unknown>): Record<string, unknown> | string {
  const out: Record<string, unknown> = {};
  if ("name" in body) {
    const name = String(body.name ?? "").trim();
    if (!name) return "A name is required";
    out.name = name;
  }
  if ("endsAt" in body) {
    if (body.endsAt == null || body.endsAt === "") out.endsAt = null;
    else {
      const d = new Date(String(body.endsAt));
      if (Number.isNaN(d.getTime())) return "End is not a date";
      out.endsAt = d;
    }
  }
  if ("rounding" in body) {
    const r = Number(body.rounding);
    if (![1, 5, 10, 50, 100].includes(r)) return "Rounding must be 1, 5, 10, 50 or 100";
    out.rounding = r;
  }
  if ("channels" in body) {
    const ch = (Array.isArray(body.channels) ? body.channels : []).map(String).filter((c) => c === "SHOPIFY" || c === "SITOO");
    if (!ch.length) return "Pick at least one channel";
    out.channels = ch;
  }
  if ("tagsAdd" in body) out.tagsAdd = tagList(body.tagsAdd);
  if ("salesDays" in body) {
    const d = Number(body.salesDays);
    if (!Number.isInteger(d) || d < 1 || d > 365) return "The sales window must be 1 to 365 days";
    out.salesDays = d;
  }
  if ("elasticity" in body) {
    const e = Number(body.elasticity);
    if (!(e >= 0 && e <= 10)) return "Elasticity must be between 0 and 10";
    out.elasticity = e.toFixed(2);
  }
  return out;
}

/** The whole set-list in one compact read: what the page needs, nothing more. */
export async function loadSaleDetail(id: string) {
  const sale = await prisma.eosSale.findUnique({
    where: { id },
    include: { rounds: { orderBy: { number: "asc" } } },
  });
  if (!sale) return null;
  const items = await prisma.eosItem.findMany({
    where: { saleId: id },
    include: {
      discounts: { select: { roundId: true, percentOff: true, updatedBy: true, updatedAt: true } },
      suggestions: { select: { roundId: true, percentOff: true, reason: true } },
      variants: true,
    },
    orderBy: [{ brand: "asc" }, { title: "asc" }],
  });
  const target = new Map(
    items.map((it) => {
      const by = new Map(it.discounts.map((d) => [d.roundId, d.percentOff]));
      return [it.id, sale.onlineRound == null || it.excluded || it.fullPrice == null ? 0 : effectivePercent(sale.rounds, by, sale.onlineRound) ?? 0];
    })
  );
  const pending = sale.state === "ACTIVE" && sale.onlineRound != null ? pendingItems(items, target).length : 0;
  return {
    sale: { ...sale, elasticity: Number(sale.elasticity) },
    pending,
    items: items.map((it) => ({
      id: it.id,
      colorwayId: it.colorwayId,
      sku: it.colorwaySku,
      title: it.title,
      brand: it.brand,
      season: it.season,
      category: it.category,
      gender: it.gender,
      currentPercent: it.currentPercent,
      imageRef: it.imageRef,
      fullPrice: it.fullPrice == null ? null : Number(it.fullPrice),
      online: !!it.shopifyProductId,
      reason: it.reason,
      storeStock: it.storeStock,
      warehouseStock: it.warehouseStock,
      soldStores: it.soldStores,
      soldOnline: it.soldOnline,
      excluded: it.excluded,
      consider: it.consider,
      stale: it.stale,
      appliedPercent: it.appliedPercent,
      pushState: it.pushState,
      pushNote: it.pushNote,
      /** Carries tags this sale put on online. */
      tagged: it.tagsAdded.length > 0,
      sizes: it.variants.length,
      /** roundId → percent, as set (not carried). */
      d: Object.fromEntries(it.discounts.map((x) => [x.roundId, x.percentOff])),
      /** roundId → the model's suggestion for that round (p null = none, `why` says why). Advice only. */
      s: Object.fromEntries(it.suggestions.map((x) => [x.roundId, { p: x.percentOff, why: x.reason }])),
      /** roundId → "who, when" of the last edit. */
      by: Object.fromEntries(it.discounts.map((x) => [x.roundId, `${x.updatedBy ?? "someone"} · ${x.updatedAt.toISOString()}`])),
    })),
  };
}

export type SaleDetail = NonNullable<Awaited<ReturnType<typeof loadSaleDetail>>>;
export type SetListItem = SaleDetail["items"][number];
