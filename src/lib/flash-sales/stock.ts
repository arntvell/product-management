// Candidates for a flash sale: products on sale online, in the stores, or both,
// ranked by how much stock is sitting there.
//
// "Online"   = the Shopify product is ACTIVE, read live from Shopify. The master's
//              own status / published flags lag behind (2026-12-03: 118 FW26
//              products live on Shopify were flagged unpublished, and Alpine
//              Butternut was DRAFT in the master while ACTIVE in the shop).
// "Stores"   = linked to a Sitoo product and not archived.
// Stock is Loom's on-hand, the one place warehouse and stores are whole. Units
// sold (stores and online, last four weeks) sit next to it so slow movers stand out.
//
// Season "NOW" (the default) is everything selling now: each product filed under
// its selling season (current season, else CONTINUITY, else an older season), so
// carry-over brands filed under CONTINUITY show up too. Upcoming-only products
// are left out unless their season is picked; "ALL" includes them too.
// Vintage one-offs are left out.
import { prisma } from "@/lib/db";
import { loomStockAll, loomStockFor, type LoomStock } from "@/lib/loom/stock";
import { currentSellingSeason, sellingSeasonOf } from "@/lib/master/selling-season";
import { seasonSortValue } from "@/lib/master/classify";
import { shopifyGraphQL } from "@/lib/shopify/client";
import { SALES_DAYS, unitsSold } from "./sales";

export const SELLING_NOW = "NOW";
export const ALL_SEASONS = "ALL";

export interface StockCandidate {
  colorwayId: string;
  colorwaySku: string;
  title: string;
  brand: string;
  category: string | null;
  season: string;
  price: number | null;
  onHand: number;
  warehouse: number;
  stores: number;
  sizes: number;
  online: boolean;
  inStores: boolean;
  /** Units sold over the last SALES_DAYS days, all sizes. */
  soldStores: number;
  soldOnline: number;
}

export interface StockCandidates {
  season: string;
  seasons: string[];
  rows: StockCandidate[];
  salesDays: number;
  /** Set when sales could not be read; stock still shows. */
  salesError: string | null;
}

/** Live Shopify status per product GID. */
async function shopifyStatuses(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 250) chunks.push(ids.slice(i, i + 250));
  for (let i = 0; i < chunks.length; i += 4) {
    await Promise.all(
      chunks.slice(i, i + 4).map(async (chunk) => {
        const r = await shopifyGraphQL<{ nodes: ({ id: string; status: string } | null)[] }>(
          `query($ids:[ID!]!){ nodes(ids:$ids){ ... on Product { id status } } }`,
          { ids: chunk }
        );
        for (const n of r.nodes) if (n?.id) out.set(n.id, n.status);
      })
    );
  }
  return out;
}

export async function stockCandidates(seasonCode?: string): Promise<StockCandidates> {
  const pick = (seasonCode || SELLING_NOW).toUpperCase();
  const current = currentSellingSeason();
  const currentVal = seasonSortValue(current)!;
  const seasons = (await prisma.season.findMany({ select: { code: true }, orderBy: { sortOrder: "desc" } }))
    .map((s) => s.code)
    .filter((c) => c !== "STORAGE");

  const spanning = pick === SELLING_NOW || pick === ALL_SEASONS;
  const colorways = await prisma.colorway.findMany({
    where: {
      archived: false,
      kind: "MERCHANDISE",
      NOT: { brand: { name: "Vintage" } },
      entries: { some: { cancelled: false, ...(spanning ? {} : { season: { code: pick } }) } },
    },
    select: {
      id: true,
      colorwaySku: true,
      name: true,
      status: true,
      vendor: true,
      brand: { select: { name: true } },
      categoryRef: { select: { name: true } },
      style: { select: { styleName: true } },
      entries: { where: { cancelled: false }, select: { season: { select: { code: true } } } },
      publications: { where: { channel: "SHOPIFY" }, select: { externalId: true } },
      variants: { select: { variantSku: true, channelRefs: { where: { channel: "SITOO" }, select: { id: true } } } },
      prices: {
        where: { currency: "NOK", priceType: "MSRP" },
        select: { amount: true, season: { select: { code: true } } },
      },
    },
  });

  // The season each product is shown (and priced) under.
  const filed = colorways
    .map((c) => {
      const codes = c.entries.map((e) => e.season.code);
      const season = spanning ? sellingSeasonOf(codes) : pick;
      return { c, season };
    })
    .filter((x): x is { c: (typeof colorways)[number]; season: string } => {
      if (!x.season || x.season === "STORAGE") return false;
      if (pick !== SELLING_NOW) return true;
      const v = seasonSortValue(x.season);
      return v == null || v <= currentVal; // CONTINUITY, current or older — not upcoming
    });

  const gids = filed.map((x) => x.c.publications[0]?.externalId).filter((g): g is string => !!g);
  let salesError: string | null = null;
  const loadStock = async (): Promise<Map<string, LoomStock>> => {
    if (!spanning) return loomStockFor(pick, filed.map(({ c }) => ({ id: c.id, sku: c.colorwaySku })));
    const all = await loomStockAll();
    const out = new Map<string, LoomStock>();
    for (const { c } of filed) {
      const s = all.get(c.id) ?? all.get(c.colorwaySku.toUpperCase());
      if (s) out.set(c.id, s);
    }
    return out;
  };
  const [statuses, stock, sold] = await Promise.all([
    shopifyStatuses(gids),
    loadStock(),
    unitsSold().catch((err) => {
      salesError = err instanceof Error ? err.message : String(err);
      return null;
    }),
  ]);
  const sum = (m: Map<string, number> | undefined, skus: string[]) =>
    m ? skus.reduce((n, sku) => n + (m.get(sku.toUpperCase()) ?? 0), 0) : 0;

  const rows: StockCandidate[] = [];
  for (const { c, season } of filed) {
    const gid = c.publications[0]?.externalId;
    const online = !!gid && statuses.get(gid) === "ACTIVE";
    const inStores = c.status !== "ARCHIVED" && c.variants.some((v) => v.channelRefs.length > 0);
    if (!online && !inStores) continue;
    const s = stock.get(c.id);
    const price = c.prices.find((p) => p.season?.code === season) ?? c.prices[0];
    const skus = c.variants.map((v) => v.variantSku);
    rows.push({
      colorwayId: c.id,
      colorwaySku: c.colorwaySku,
      title: `${c.style.styleName} ${c.name}`.trim(),
      brand: c.brand?.name ?? c.vendor ?? "",
      category: c.categoryRef?.name ?? null,
      season,
      price: price ? Number(price.amount) : null,
      onHand: s?.total ?? 0,
      warehouse: s?.warehouse ?? 0,
      stores: s?.stores ?? 0,
      sizes: c.variants.length,
      online,
      inStores,
      soldStores: sum(sold?.stores, skus),
      soldOnline: sum(sold?.online, skus),
    });
  }
  rows.sort((a, b) => b.onHand - a.onHand || a.title.localeCompare(b.title));
  return { season: pick, seasons: [SELLING_NOW, ALL_SEASONS, ...seasons], rows, salesDays: SALES_DAYS, salesError };
}
