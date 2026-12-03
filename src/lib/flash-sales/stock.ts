// Candidates for a flash sale: products on sale BOTH online and in the stores,
// ranked by how much stock is sitting there. Feeds the slide-in on the flash
// sales page.
//
// "On sale online" = live on Shopify (master status ACTIVE and published).
// "In the stores"  = linked to a Sitoo product. Stock is Loom's on-hand, the one
// place warehouse and stores are whole. Ranked by on-hand: the simplest measure
// of what is left to move; units sold (stores and online, last four weeks) sit
// next to it so slow movers stand out.
import { prisma } from "@/lib/db";
import { loomStockFor } from "@/lib/loom/stock";
import { currentSellingSeason } from "@/lib/master/selling-season";
import { SALES_DAYS, unitsSold } from "./sales";

export interface StockCandidate {
  colorwayId: string;
  colorwaySku: string;
  title: string;
  brand: string;
  category: string | null;
  price: number | null;
  onHand: number;
  warehouse: number;
  stores: number;
  sizes: number;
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

export async function stockCandidates(seasonCode?: string): Promise<StockCandidates> {
  const season = (seasonCode || currentSellingSeason()).toUpperCase();
  const seasons = (await prisma.season.findMany({ select: { code: true }, orderBy: { sortOrder: "desc" } })).map((s) => s.code);

  const entries = await prisma.seasonEntry.findMany({
    where: {
      season: { code: season },
      cancelled: false,
      colorway: {
        archived: false,
        kind: "MERCHANDISE",
        status: "ACTIVE",
        publications: { some: { channel: "SHOPIFY", published: true } },
        variants: { some: { channelRefs: { some: { channel: "SITOO" } } } },
      },
    },
    select: {
      colorway: {
        select: {
          id: true,
          colorwaySku: true,
          name: true,
          vendor: true,
          brand: { select: { name: true } },
          categoryRef: { select: { name: true } },
          style: { select: { styleName: true } },
          variants: { select: { variantSku: true } },
          prices: {
            where: { currency: "NOK", priceType: "MSRP", season: { code: season } },
            select: { amount: true },
            take: 1,
          },
        },
      },
    },
  });

  const cws = entries.map((e) => e.colorway);
  let salesError: string | null = null;
  const [stock, sold] = await Promise.all([
    cws.length ? loomStockFor(season, cws.map((c) => ({ id: c.id, sku: c.colorwaySku }))) : Promise.resolve(new Map()),
    unitsSold().catch((err) => {
      salesError = err instanceof Error ? err.message : String(err);
      return null;
    }),
  ]);
  const sum = (m: Map<string, number> | undefined, skus: string[]) =>
    m ? skus.reduce((n, sku) => n + (m.get(sku.toUpperCase()) ?? 0), 0) : 0;

  const rows: StockCandidate[] = cws.map((c) => {
    const s = stock.get(c.id);
    return {
      colorwayId: c.id,
      colorwaySku: c.colorwaySku,
      title: `${c.style.styleName} ${c.name}`.trim(),
      brand: c.brand?.name ?? c.vendor ?? "",
      category: c.categoryRef?.name ?? null,
      price: c.prices[0] ? Number(c.prices[0].amount) : null,
      onHand: s?.total ?? 0,
      warehouse: s?.warehouse ?? 0,
      stores: s?.stores ?? 0,
      sizes: c.variants.length,
      soldStores: sum(sold?.stores, c.variants.map((v) => v.variantSku)),
      soldOnline: sum(sold?.online, c.variants.map((v) => v.variantSku)),
    };
  });
  rows.sort((a, b) => b.onHand - a.onHand || a.title.localeCompare(b.title));
  return { season, seasons, rows, salesDays: SALES_DAYS, salesError };
}
