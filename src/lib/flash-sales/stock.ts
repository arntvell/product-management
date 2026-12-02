// Candidates for a flash sale: products on sale BOTH online and in the stores,
// ranked by how much stock is sitting there. Feeds the slide-in on the flash
// sales page.
//
// "On sale online" = live on Shopify (master status ACTIVE and published).
// "In the stores"  = linked to a Sitoo product. Stock is Loom's on-hand, the one
// place warehouse and stores are whole. Ranked by on-hand: the simplest measure
// of what is left to move. Sell-through would be better and is not here yet.
import { prisma } from "@/lib/db";
import { loomStockFor } from "@/lib/loom/stock";
import { currentSellingSeason } from "@/lib/master/selling-season";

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
}

export async function stockCandidates(seasonCode?: string): Promise<{ season: string; seasons: string[]; rows: StockCandidate[] }> {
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
          _count: { select: { variants: true } },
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
  const stock = cws.length ? await loomStockFor(season, cws.map((c) => ({ id: c.id, sku: c.colorwaySku }))) : new Map();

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
      sizes: c._count.variants,
    };
  });
  rows.sort((a, b) => b.onHand - a.onHand || a.title.localeCompare(b.title));
  return { season, seasons, rows };
}
