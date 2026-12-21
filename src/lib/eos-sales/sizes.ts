// One product's sizes, for the set-list's size curtain: stock per location
// (Loom), units sold (last 28 days), the till's price (Sitoo Standard), the
// shop's live price, and what the sale has set. Read on demand — opening a
// product costs one Loom and one Shopify lookup, never the whole list.
import { prisma } from "@/lib/db";
import { loomGet } from "@/lib/loom/client";
import { unitsSold } from "@/lib/flash-sales/sales";
import { fetchProducts, sitooStandardPrices } from "@/lib/flash-sales/select";
import { sortSizes } from "@/lib/master/size-order";

export interface SizeRow {
  sku: string;
  size: string;
  /** On hand per location, e.g. { "Livid Oslo": 2, "Livid Sentrallager": 5 }. */
  stock: Record<string, number>;
  stores: number;
  warehouse: number;
  soldStores: number;
  soldOnline: number;
  tillPrice: number | null;
  onlinePrice: number | null;
  onlineCompareAt: number | null;
  /** What this sale has set, if anything (online / in its till list). */
  salePrice: number | null;
  sitooSalePrice: number | null;
  /** Shopify sells it; Origio does not hold it (added by the sale). */
  shopifyOnly: boolean;
}

export interface ItemSizes {
  sizes: SizeRow[];
  locations: string[];
  errors: string[];
}

interface LoomRow {
  colorway_sku: string;
  variants: { variant_sku: string; stock?: { location: string; source: string; on_hand: number | null }[] }[];
}

export async function itemSizes(saleId: string, itemId: string): Promise<ItemSizes | null> {
  const item = await prisma.eosItem.findFirst({ where: { id: itemId, saleId }, include: { variants: true, sale: { select: { salesDays: true } } } });
  if (!item) return null;
  const master = await prisma.variant.findMany({ where: { colorwayId: item.colorwayId }, select: { variantSku: true, sizeLabel: true } });
  const errors: string[] = [];
  const soft = <T,>(label: string, p: Promise<T>, fallback: T) =>
    p.catch((err) => {
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return fallback;
    });

  const [loom, sold, standard, live] = await Promise.all([
    soft("Loom", loomGet<{ rows: LoomRow[] }>("products", { sku: item.colorwaySku }), { rows: [] as LoomRow[] }),
    soft("sales", unitsSold(item.sale.salesDays), null),
    soft("Sitoo", sitooStandardPrices(), new Map()),
    item.shopifyProductId ? soft("Shopify", fetchProducts([item.shopifyProductId]), []) : Promise.resolve([]),
  ]);

  const loomRow = loom.rows.find((r) => r.colorway_sku.toUpperCase() === item.colorwaySku.toUpperCase());
  const stockBySku = new Map((loomRow?.variants ?? []).map((v) => [v.variant_sku.toUpperCase(), v.stock ?? []]));
  const liveBySku = new Map((live[0]?.variants ?? []).filter((v) => v.sku).map((v) => [v.sku!.toUpperCase(), v]));
  const sizeOf = new Map(master.map((m) => [m.variantSku.toUpperCase(), m.sizeLabel]));
  const recBySku = new Map(item.variants.map((v) => [v.sku.toUpperCase(), v]));

  // Every size anyone knows of: Origio's, the sale's, Shopify's.
  const skus = new Map<string, string>();
  for (const m of master) skus.set(m.variantSku.toUpperCase(), m.variantSku);
  for (const v of item.variants) skus.set(v.sku.toUpperCase(), v.sku);
  for (const v of live[0]?.variants ?? []) if (v.sku) skus.set(v.sku.toUpperCase(), v.sku);

  const locations = new Set<string>();
  const rows: SizeRow[] = [...skus].map(([key, sku]) => {
    const stock: Record<string, number> = {};
    let stores = 0, warehouse = 0;
    for (const s of stockBySku.get(key) ?? []) {
      const n = Math.max(s.on_hand ?? 0, 0);
      if (!n) continue;
      stock[s.location] = (stock[s.location] ?? 0) + n;
      locations.add(s.location);
      if (s.source === "pio") warehouse += n;
      else stores += n;
    }
    const lv = liveBySku.get(key);
    const rec = recBySku.get(key);
    return {
      sku,
      // The size label from Origio, else the SKU's last segment (sizes only Shopify has).
      size: sizeOf.get(key) ?? sku.split("-").pop() ?? sku,
      stock,
      stores,
      warehouse,
      soldStores: sold?.stores.get(key) ?? 0,
      soldOnline: sold?.online.get(key) ?? 0,
      tillPrice: standard.get(key)?.price ?? null,
      onlinePrice: lv ? Number(lv.price) : null,
      onlineCompareAt: lv?.compareAtPrice && Number(lv.compareAtPrice) > 0 ? Number(lv.compareAtPrice) : null,
      salePrice: rec?.salePrice == null ? null : Number(rec.salePrice),
      sitooSalePrice: rec?.sitooSalePrice == null ? null : Number(rec.sitooSalePrice),
      shopifyOnly: !sizeOf.has(key) && !!lv,
    };
  });

  const order = sortSizes(rows.map((r) => r.size));
  if (order) rows.sort((a, b) => order.indexOf(a.size) - order.indexOf(b.size));
  // Warehouse first, then the stores alphabetically.
  const locs = [...locations].sort((a, b) => (a.includes("Sentrallager") ? -1 : b.includes("Sentrallager") ? 1 : a.localeCompare(b)));
  return { sizes: rows, locations: locs, errors };
}
