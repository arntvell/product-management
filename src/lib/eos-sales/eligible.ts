// Which products are up for the end-of-season sale, and the facts the set-list
// shows about each one.
//
// IN when either:
//   (and OFFERED, not added: "warehouse" — stock only in the warehouse, no SALE
//   tag, not next season's. People add these one by one from the set-list.)
//   - "stores"    Loom shows at least one unit on hand in a store (Sitoo source).
//                 Warehouse-only stock does not count.
//   - "sale-tag"  the product carries a sale tag (SALE, SALE_SS26, FW22SALE_F, Sale…
//                 but not presale-ss26) and has stock somewhere.
// OUT, always:
//   - vintage (brands "Vintage" and "VINTAGE PACK")
//   - anything that is not MERCHANDISE (samples, sale buckets, materials …)
//     and the "Sample" category
//   - imperfects: an IMP token in the SKU, or the name marker (trailing "*",
//     the word "imperfect") — individual imperfects are MERCHANDISE, so the
//     kind alone does not catch them
//   - factory stock: Loom's product feed carries only the warehouse (Pio) and the
//     stores (Sitoo), so stock at a factory never makes a product eligible.
//
// The full price shown is the till's (Sitoo Standard), else Origio's MSRP. At push
// time each channel discounts off its OWN full price (see run.ts): the discount is
// always off the full price, never off a price already reduced.
import { prisma } from "@/lib/db";
import { isImperfect } from "@/lib/cin7/import";
import { loomStockAll } from "@/lib/loom/stock";
import { currentSellingSeason, sellingSeasonOf } from "@/lib/master/selling-season";
import { seasonSortValue } from "@/lib/master/classify";
import { shopifyGraphQL } from "@/lib/shopify/client";
import { unitsSold } from "@/lib/flash-sales/sales";
import { sitooStandardPrices, type StandardPrices } from "@/lib/flash-sales/select";

/** "warehouse": stock only in the warehouse, no SALE tag — offered, not added (see items.ts). */
export type EosReason = "stores" | "sale-tag" | "manual" | "warehouse";

export interface EosCandidate {
  colorwayId: string;
  colorwaySku: string;
  title: string;
  brand: string;
  season: string | null;
  category: string | null;
  gender: string | null;
  /** Online discount now (compare-at vs price), 0 when at full price or not online. */
  currentPercent: number;
  imageRef: string | null;
  fullPrice: number | null;
  shopifyProductId: string | null;
  reason: EosReason;
  storeStock: number;
  warehouseStock: number;
  soldStores: number;
  soldOnline: number;
  skus: string[];
}

/** A sale tag: contains SALE, but not "presale". Case-insensitive. */
export function isSaleTag(tag: string): boolean {
  const t = tag.trim().toUpperCase();
  return t.includes("SALE") && !t.includes("PRESALE");
}

const VINTAGE_BRANDS = ["vintage", "vintage pack"];

export function isVintageBrand(name: string | null | undefined): boolean {
  return VINTAGE_BRANDS.includes((name ?? "").trim().toLowerCase());
}

const COLORWAY_SELECT = {
  id: true,
  colorwaySku: true,
  name: true,
  tags: true,
  vendor: true,
  kind: true,
  brand: { select: { name: true } },
  categoryRef: { select: { name: true } },
  style: { select: { styleName: true, gender: true, unisex: true } },
  entries: { where: { cancelled: false }, select: { season: { select: { code: true } } } },
  publications: { where: { channel: "SHOPIFY" as const }, select: { externalId: true } },
  variants: { select: { variantSku: true } },
  prices: { where: { currency: "NOK", priceType: "MSRP" as const }, select: { amount: true, season: { select: { code: true } } } },
  media: { where: { mediaType: "IMAGE" }, orderBy: { position: "asc" as const }, select: { url: true }, take: 1 },
  seasonImages: { where: { slot: "MAIN" as const }, select: { url: true }, take: 1 },
};

/** Why a colourway can never be in the sale, or null when it can. */
function hardExclusion(c: {
  colorwaySku: string;
  name: string;
  kind: string;
  brand: { name: string } | null;
  categoryRef: { name: string } | null;
}): string | null {
  if (isVintageBrand(c.brand?.name)) return "vintage";
  if (c.kind !== "MERCHANDISE") return c.kind.toLowerCase();
  if ((c.categoryRef?.name ?? "").trim().toLowerCase() === "sample") return "sample";
  if (isImperfect(c.colorwaySku, c.name)) return "imperfect";
  return null;
}

/**
 * Every eligible product now. Reads Loom's whole catalogue (~30 s, cached 10
 * min) and four weeks of sales. `extraIds` are colourways added by hand: they
 * skip the stock and tag rules but never the hard exclusions.
 */
export async function eosCandidates(
  extraIds: string[] = [],
  /** Price as of this moment's selling season — the sale's creation, so 1 January does not move a base. */
  asOf: Date = new Date(),
  salesDays = 90
): Promise<{ rows: EosCandidate[]; salesError: string | null; fallbackPrices: string[] }> {
  const colorways = await prisma.colorway.findMany({
    where: { archived: false, kind: "MERCHANDISE" },
    select: COLORWAY_SELECT,
  });
  let salesError: string | null = null;
  const [stock, standard, sold] = await Promise.all([
    loomStockAll(),
    sitooStandardPrices().catch(() => new Map() as StandardPrices),
    unitsSold(salesDays).catch((err) => {
      salesError = err instanceof Error ? err.message : String(err);
      return null;
    }),
  ]);
  const extra = new Set(extraIds);
  const sum = (m: Map<string, number> | undefined, skus: string[]) =>
    m ? skus.reduce((n, sku) => n + (m.get(sku.toUpperCase()) ?? 0), 0) : 0;

  const rows: EosCandidate[] = [];
  /** Products priced from another season's MSRP: none for their selling season. */
  const fallbackPrices: string[] = [];
  for (const c of colorways) {
    if (hardExclusion(c)) continue;
    const s = stock.get(c.id) ?? stock.get(c.colorwaySku.toUpperCase());
    const storeStock = s?.stores ?? 0;
    const warehouseStock = s?.warehouse ?? 0;
    let reason: EosReason | null = null;
    if (storeStock > 0) reason = "stores";
    else if (c.tags.some(isSaleTag) && storeStock + warehouseStock > 0) reason = "sale-tag";
    else if (extra.has(c.id)) reason = "manual";
    // Warehouse only: offered as an opt-in pool, never added on its own. Not
    // next season's products — they have no place in an end-of-season sale.
    else if (warehouseStock > 0 && !isUpcoming(c.entries.map((e) => e.season.code), c.tags)) reason = "warehouse";
    if (!reason) continue;
    rows.push(toCandidate(c, reason, storeStock, warehouseStock, sold));
  }
  await fillShopifyFacts(rows);
  return { rows, salesError, fallbackPrices };

  function toCandidate(
    c: (typeof colorways)[number],
    reason: EosReason,
    storeStock: number,
    warehouseStock: number,
    soldMaps: Awaited<ReturnType<typeof unitsSold>> | null
  ): EosCandidate {
    const codes = c.entries.map((e) => e.season.code);
    // Priced under the season it is SELLING in (the push rule)…
    const selling = sellingSeasonOf(codes, asOf);
    const price = c.prices.find((p) => p.season?.code === selling) ?? c.prices[0];
    // Shown as the till's price — what the stores charge and discount from —
    // falling back to Origio's MSRP for products the stores do not sell.
    const till = c.variants.map((v) => standard.get(v.variantSku.toUpperCase())?.price ?? 0).filter((n) => n > 0);
    if (!till.length && price && price.season?.code !== selling) fallbackPrices.push(c.colorwaySku);
    // …but shown and filtered under the newest real season it belongs to: most
    // carry-over products sell under CONTINUITY, which says nothing about them.
    const season = displaySeason(codes, c.tags) ?? selling;
    const skus = c.variants.map((v) => v.variantSku);
    return {
      colorwayId: c.id,
      colorwaySku: c.colorwaySku,
      title: productTitle(c.style.styleName, c.name),
      brand: c.brand?.name ?? c.vendor ?? "—",
      season,
      category: c.categoryRef?.name ?? null,
      gender: genderOf(c.style.gender, c.style.unisex, c.tags),
      currentPercent: 0,
      imageRef: c.media[0]?.url ?? c.seasonImages[0]?.url ?? null,
      fullPrice: till.length ? Math.max(...till) : price ? Number(price.amount) : null,
      shopifyProductId: c.publications[0]?.externalId ?? null,
      reason,
      storeStock,
      warehouseStock,
      soldStores: sum(soldMaps?.stores, skus),
      soldOnline: sum(soldMaps?.online, skus),
      skus,
    };
  }
}

/**
 * Colourways for pasted SKUs (colourway or size SKUs), with why any cannot be
 * added. Used by "Add by SKU".
 */
export async function resolveManual(skus: string[]): Promise<{ ids: string[]; refused: string[] }> {
  const wanted = [...new Set(skus.map((s) => s.trim()).filter(Boolean))];
  if (!wanted.length) return { ids: [], refused: [] };
  const byCw = await prisma.colorway.findMany({
    where: { colorwaySku: { in: wanted, mode: "insensitive" } },
    select: { id: true, colorwaySku: true, name: true, kind: true, archived: true, brand: { select: { name: true } }, categoryRef: { select: { name: true } } },
  });
  const byVariant = await prisma.variant.findMany({
    where: { variantSku: { in: wanted, mode: "insensitive" } },
    select: {
      variantSku: true,
      colorway: { select: { id: true, colorwaySku: true, name: true, kind: true, archived: true, brand: { select: { name: true } }, categoryRef: { select: { name: true } } } },
    },
  });
  const found = new Map<string, (typeof byCw)[number]>();
  for (const c of byCw) found.set(c.colorwaySku.toUpperCase(), c);
  for (const v of byVariant) found.set(v.variantSku.toUpperCase(), v.colorway);
  const ids = new Set<string>();
  const refused: string[] = [];
  for (const s of wanted) {
    const c = found.get(s.toUpperCase());
    if (!c) { refused.push(`${s}: not in Origio`); continue; }
    if (c.archived) { refused.push(`${s}: archived`); continue; }
    const why = hardExclusion(c);
    if (why) { refused.push(`${s}: ${why} — never in the sale`); continue; }
    ids.add(c.id);
  }
  return { ids: [...ids], refused };
}

/**
 * The season a product is shown and filtered under: the newest regular season
 * entry up to now, else the earliest upcoming one. A product filed only under
 * CONTINUITY (most Cin7 imports) falls back to its season tags — a bare "SS26"
 * / "FW25", then a sale tag's season ("SALE_SS26", "FW22SALE_F") — newest first.
 */
export function displaySeason(codes: string[], tags: string[] = []): string | null {
  const fromEntries = newestSeason(codes);
  if (fromEntries) return fromEntries;
  const bare = tags.map((t) => t.trim().toUpperCase()).filter((t) => /^(SS|FW)\d{2}$/.test(t));
  const fromBare = newestSeason(bare);
  if (fromBare) return fromBare;
  const fromSale = tags.flatMap((t) => {
    const m = t.toUpperCase().match(/(SS|FW)_?(\d{2})/);
    return m ? [`${m[1]}${m[2]}`] : [];
  });
  return newestSeason(fromSale);
}

function newestSeason(codes: string[]): string | null {
  const cur = seasonSortValue(currentSellingSeason())!;
  const reg = [...new Set(codes.map((c) => c.toUpperCase()))]
    .map((c) => ({ c, v: seasonSortValue(c) }))
    .filter((x): x is { c: string; v: number } => x.v != null);
  const past = reg.filter((x) => x.v <= cur).sort((a, b) => b.v - a.v);
  if (past.length) return past[0].c;
  const next = reg.filter((x) => x.v > cur).sort((a, b) => a.v - b.v);
  return next[0]?.c ?? null;
}

/**
 * From the live Shopify product: the featured image for products without a
 * photo in Origio (most of the stock-led list), and the online discount now —
 * the sales of the last four weeks happened at that price, which the
 * weeks-to-sell-out estimate needs to know.
 */
async function fillShopifyFacts(rows: EosCandidate[]): Promise<void> {
  const byId = new Map(rows.filter((r) => r.shopifyProductId).map((r) => [r.shopifyProductId!, r]));
  const ids = [...byId.keys()];
  type Node = {
    id: string;
    featuredMedia: { preview: { image: { url: string } | null } | null } | null;
    variants: { nodes: { price: string; compareAtPrice: string | null }[] };
  } | null;
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50));
  for (let i = 0; i < chunks.length; i += 4) {
    await Promise.all(
      chunks.slice(i, i + 4).map(async (chunk) => {
        try {
          const d = await shopifyGraphQL<{ nodes: Node[] }>(
            `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id
               featuredMedia { preview { image { url(transform: { maxWidth: 160 }) } } }
               variants(first: 1) { nodes { price compareAtPrice } } } } }`,
            { ids: chunk }
          );
          for (const n of d.nodes) {
            const r = n?.id ? byId.get(n.id) : undefined;
            if (!r || !n) continue;
            const url = n.featuredMedia?.preview?.image?.url;
            if (!r.imageRef && url) r.imageRef = url;
            const v = n.variants.nodes[0];
            const price = v ? Number(v.price) : 0;
            const cmp = v?.compareAtPrice ? Number(v.compareAtPrice) : 0;
            r.currentPercent = cmp > price && price > 0 ? Math.round((1 - price / cmp) * 100) : 0;
          }
        } catch {
          // A convenience: the list is built without it.
        }
      })
    );
  }
}

/** "Men" | "Women" | "Unisex" from the style, else from MEN/WOMEN tags. */
export function genderOf(styleGender: string | null | undefined, unisex: boolean, tags: string[]): string | null {
  if (unisex) return "Unisex";
  const g = (styleGender ?? "").trim().toLowerCase();
  if (g === "men" || g === "male" || g === "herre") return "Men";
  if (g === "women" || g === "female" || g === "dame") return "Women";
  const up = tags.map((t) => t.trim().toUpperCase());
  const men = up.some((t) => t === "MEN" || t.startsWith("MEN_"));
  const women = up.some((t) => t === "WOMEN" || t.startsWith("WOMEN_"));
  if (men && women) return "Unisex";
  if (men) return "Men";
  if (women) return "Women";
  return null;
}

/** "Style Colour", without repeating a style the colourway name already starts with. */
export function productTitle(style: string, name: string): string {
  const st = style.trim(), nm = name.trim();
  if (!st) return nm;
  if (nm.toLowerCase().startsWith(st.toLowerCase())) return nm;
  return `${st} ${nm}`.trim();
}

/** A product whose newest season is after the one selling now (e.g. SS27 while FW26 sells). */
export function isUpcoming(codes: string[], tags: string[] = []): boolean {
  const shown = displaySeason(codes, tags);
  const v = shown ? seasonSortValue(shown) : null;
  return v != null && v > seasonSortValue(currentSellingSeason())!;
}
