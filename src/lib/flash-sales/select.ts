// What a flash sale covers, and at what price — read live, never from a plan
// made days earlier. Used by the preview (nothing written) and by the start.
//
// A selection is a UNION: a product is in if it matches any of the criteria.
//   skus           colourway SKUs (every size) or single variant SKUs, pasted
//   collectionIds  Shopify collections
//   vendors / productTypes / tags   Shopify product fields
//
// Online, the unit is the Shopify product: its live price is the base, and a
// product already marked down (compareAtPrice above price — the vintage sale,
// another flash) is skipped whole rather than marked down twice. In the stores
// the unit is the SKU: the base is the Sitoo Standard price list, so the till
// discount is off the till's own price, and a SKU Sitoo does not sell is
// simply not in the list.
import { prisma } from "@/lib/db";
import { shopifyGraphQL } from "@/lib/shopify/client";
import { listPricelistItems, listPricelists } from "@/lib/sitoo/client";

export interface FlashSelection {
  skus: string[];
  collectionIds: string[];
  vendors: string[];
  productTypes: string[];
  tags: string[];
}

export function normalizeSelection(raw: unknown): FlashSelection {
  const r = (raw ?? {}) as Partial<Record<keyof FlashSelection, unknown>>;
  const list = (v: unknown) =>
    [...new Set((Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean))];
  return {
    // As typed: SKUs are mixed-case (LIV-BRNS-JPN-15ozrw), and every lookup
    // below matches case-insensitively and keeps each system's own spelling.
    skus: list(r.skus),
    collectionIds: list(r.collectionIds),
    vendors: list(r.vendors),
    productTypes: list(r.productTypes),
    tags: list(r.tags),
  };
}

export function selectionIsEmpty(s: FlashSelection): boolean {
  return !s.skus.length && !s.collectionIds.length && !s.vendors.length && !s.productTypes.length && !s.tags.length;
}

/** Sale price: percent off, to the nearest `rounding` kroner. */
export function salePriceOf(base: number, percentOff: number, rounding: number): number {
  const raw = base * (1 - percentOff / 100);
  const step = rounding > 0 ? rounding : 1;
  return Math.round(raw / step) * step;
}

const money = (n: number) => n.toFixed(2);

// ---------------------------------------------------------------------------
// Shopify
// ---------------------------------------------------------------------------

export interface LiveProduct {
  id: string;
  title: string;
  handle: string;
  status: string;
  vendor: string;
  tags: string[];
  totalInventory: number;
  variants: { id: string; sku: string | null; price: string; compareAtPrice: string | null }[];
}

const PRODUCT_FIELDS = `
  id title handle status vendor tags totalInventory
  variants(first: 100) { nodes { id sku price compareAtPrice } }`;

type RawProduct = Omit<LiveProduct, "variants"> & { variants: { nodes: LiveProduct["variants"] } };
const flatten = (p: RawProduct): LiveProduct => ({ ...p, variants: p.variants.nodes });

export async function fetchProducts(ids: string[]): Promise<LiveProduct[]> {
  const out: LiveProduct[] = [];
  // Five at a time: variants(first: 100) costs ~100 points a product and
  // Shopify refuses a single query over 1,000.
  for (let i = 0; i < ids.length; i += 5) {
    const d = await shopifyGraphQL<{ nodes: (RawProduct | null)[] }>(
      `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { ${PRODUCT_FIELDS} } } }`,
      { ids: ids.slice(i, i + 5) }
    );
    for (const n of d.nodes) if (n && n.id) out.push(flatten(n));
  }
  return out;
}

async function productIdsByQuery(query: string): Promise<string[]> {
  const ids: string[] = [];
  let after: string | null = null;
  do {
    const d: { products: { nodes: { id: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } =
      await shopifyGraphQL(
        `query($q: String!, $after: String) { products(first: 250, query: $q, after: $after) {
           nodes { id } pageInfo { hasNextPage endCursor } } }`,
        { q: query, after }
      );
    ids.push(...d.products.nodes.map((n) => n.id));
    after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
  } while (after);
  return ids;
}

async function productIdsInCollection(collectionId: string): Promise<string[]> {
  const ids: string[] = [];
  let after: string | null = null;
  do {
    const d: {
      collection: { products: { nodes: { id: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } | null;
    } = await shopifyGraphQL(
      `query($id: ID!, $after: String) { collection(id: $id) { products(first: 250, after: $after) {
         nodes { id } pageInfo { hasNextPage endCursor } } } }`,
      { id: collectionId, after }
    );
    if (!d.collection) break;
    ids.push(...d.collection.products.nodes.map((n) => n.id));
    after = d.collection.products.pageInfo.hasNextPage ? d.collection.products.pageInfo.endCursor : null;
  } while (after);
  return ids;
}

/** Shopify variant SKU → product id, for exact SKUs. */
async function productIdsForSkus(skus: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < skus.length; i += 40) {
    const q = skus.slice(i, i + 40).map((s) => `sku:"${s.replace(/"/g, "")}"`).join(" OR ");
    const d = await shopifyGraphQL<{ productVariants: { nodes: { sku: string | null; product: { id: string } }[] } }>(
      `query($q: String!) { productVariants(first: 250, query: $q) { nodes { sku product { id } } } }`,
      { q }
    );
    for (const n of d.productVariants.nodes) if (n.sku) out.set(n.sku.toUpperCase(), n.product.id);
  }
  return out;
}

const quote = (v: string) => `'${v.replace(/'/g, "\\'")}'`;

// ---------------------------------------------------------------------------
// Sitoo Standard prices — cached briefly: a preview and a start minutes apart
// should not each read 15,000 rows.
// ---------------------------------------------------------------------------

/** Keyed by upper-cased SKU; `sku` is Sitoo's own spelling, which is what a price list must be sent. */
export type StandardPrices = Map<string, { sku: string; price: number }>;
let standardCache: { at: number; prices: StandardPrices } | null = null;

export async function sitooStandardPrices(fresh = false): Promise<StandardPrices> {
  if (!fresh && standardCache && Date.now() - standardCache.at < 10 * 60_000) return standardCache.prices;
  const lists = await listPricelists();
  const standard = lists.find((l) => l.pricelistname.trim().toLowerCase() === "standard") ?? lists.find((l) => l.pricelistid === 1);
  if (!standard) throw new Error("Sitoo has no Standard price list");
  const items = await listPricelistItems(standard.pricelistid);
  const prices: StandardPrices = new Map(items.map((i) => [i.sku.toUpperCase(), { sku: i.sku, price: Number(i.moneyprice) }]));
  standardCache = { at: Date.now(), prices };
  return prices;
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

export interface PlannedVariant {
  sku: string;
  shopifyVariantId: string | null;
  origPrice: number | null;
  origCompareAt: number | null;
  salePrice: number | null;
  sitooPrice: number | null;
  sitooSalePrice: number | null;
}

export interface PlannedProduct {
  groupKey: string;
  shopifyProductId: string | null;
  title: string;
  handle: string | null;
  status: string | null;
  inventory: number | null;
  /** Online: will it be marked down? Null when not on Shopify / channel off. */
  online: "apply" | "skip" | null;
  /** Why it is skipped, or anything worth a second look. */
  notes: string[];
  variants: PlannedVariant[];
}

export interface FlashPlan {
  products: PlannedProduct[];
  /** Pasted SKUs found nowhere — not on Shopify, not in the master, not in Sitoo. */
  unknownSkus: string[];
  totals: { products: number; onlineApply: number; onlineSkip: number; sitooSkus: number; storeOnly: number };
}

export async function planFlashSale(input: {
  selection: FlashSelection;
  percentOff: number;
  rounding: number;
  channels: string[];
}): Promise<FlashPlan> {
  const { selection, percentOff, rounding } = input;
  const doShopify = input.channels.includes("SHOPIFY");
  const doSitoo = input.channels.includes("SITOO");

  // 1. Pasted SKUs: a colourway SKU stands for all its sizes (from the master);
  //    anything else is taken as a size SKU.
  const pasted = selection.skus;
  const colorways = pasted.length
    ? await prisma.colorway.findMany({
        where: { colorwaySku: { in: pasted, mode: "insensitive" } },
        select: { colorwaySku: true, name: true, style: { select: { styleName: true } }, variants: { select: { variantSku: true } } },
      })
    : [];
  // Keyed by upper-cased size SKU; `sku` keeps the master's spelling.
  const variantSkuToGroup = new Map<string, { key: string; title: string; sku: string }>();
  for (const c of colorways)
    for (const v of c.variants)
      variantSkuToGroup.set(v.variantSku.toUpperCase(), { key: c.colorwaySku, title: `${c.style.styleName} ${c.name}`.trim(), sku: v.variantSku });
  const cwSkus = new Set(colorways.map((c) => c.colorwaySku.toUpperCase()));
  const looseSkus = pasted.filter((s) => !cwSkus.has(s.toUpperCase()));
  // A loose size SKU the master knows still groups under its colourway.
  if (looseSkus.length) {
    const vs = await prisma.variant.findMany({
      where: { variantSku: { in: looseSkus, mode: "insensitive" } },
      select: { variantSku: true, colorway: { select: { colorwaySku: true, name: true, style: { select: { styleName: true } } } } },
    });
    for (const v of vs)
      variantSkuToGroup.set(v.variantSku.toUpperCase(), {
        key: v.colorway.colorwaySku,
        title: `${v.colorway.style.styleName} ${v.colorway.name}`.trim(),
        sku: v.variantSku,
      });
  }
  // Spellings to look for: the master's where it knows the SKU, else as pasted.
  const wanted = new Map<string, string>();
  for (const [k, g] of variantSkuToGroup) wanted.set(k, g.sku);
  for (const s of looseSkus) if (!wanted.has(s.toUpperCase())) wanted.set(s.toUpperCase(), s);
  const wantedSkus = [...wanted.values()];
  const looseUpper = new Set(looseSkus.map((s) => s.toUpperCase()));

  // 2. Shopify products: by criteria, and those carrying a wanted SKU.
  const productIds = new Set<string>();
  for (const id of selection.collectionIds) for (const p of await productIdsInCollection(id)) productIds.add(p);
  const clauses = [
    ...selection.vendors.map((v) => `vendor:${quote(v)}`),
    ...selection.productTypes.map((v) => `product_type:${quote(v)}`),
    ...selection.tags.map((v) => `tag:${quote(v)}`),
  ];
  for (let i = 0; i < clauses.length; i += 20)
    for (const p of await productIdsByQuery(clauses.slice(i, i + 20).join(" OR "))) productIds.add(p);
  const skuToProduct = wantedSkus.length ? await productIdsForSkus(wantedSkus) : new Map<string, string>();
  for (const id of skuToProduct.values()) productIds.add(id);

  const live = await fetchProducts([...productIds]);
  const standard: StandardPrices = doSitoo ? await sitooStandardPrices() : new Map();

  const sitooOf = (sku: string) => {
    const p = standard.get(sku.toUpperCase())?.price;
    if (!doSitoo || p == null || !(p > 0)) return { sitooPrice: p ?? null, sitooSalePrice: null };
    const sale = salePriceOf(p, percentOff, rounding);
    return { sitooPrice: p, sitooSalePrice: sale > 0 && sale < p ? sale : null };
  };

  const products: PlannedProduct[] = [];
  const covered = new Set<string>();

  for (const p of live) {
    const notes: string[] = [];
    const markedDown = p.variants.filter((v) => v.compareAtPrice && Number(v.compareAtPrice) > Number(v.price));
    let online: PlannedProduct["online"] = doShopify ? "apply" : null;
    if (doShopify && markedDown.length) {
      online = "skip";
      notes.push(`already marked down online (${markedDown[0].price}, was ${markedDown[0].compareAtPrice})`);
    }
    // Only live listings are marked down online. An archived or draft product
    // is still discounted in the stores if they sell it.
    if (p.status !== "ACTIVE") {
      if (online === "apply") online = "skip";
      notes.push(`not live online (${p.status.toLowerCase()})`);
    }
    if (p.totalInventory <= 0) notes.push("no stock online");

    const variants: PlannedVariant[] = p.variants.map((v) => {
      const sku = v.sku ?? "";
      if (sku) covered.add(sku.toUpperCase());
      const base = Number(v.price);
      const sale = salePriceOf(base, percentOff, rounding);
      return {
        sku,
        shopifyVariantId: v.id,
        origPrice: base,
        origCompareAt: v.compareAtPrice ? Number(v.compareAtPrice) : null,
        salePrice: online === "apply" && sale > 0 && sale < base ? sale : null,
        ...(sku ? sitooOf(sku) : { sitooPrice: null, sitooSalePrice: null }),
      };
    });
    if (online === "apply" && variants.every((v) => v.salePrice == null)) {
      online = "skip";
      notes.push("sale price would not be below the current price");
    }
    const sitooMismatch = variants.find((v) => v.sitooPrice != null && v.origPrice != null && v.sitooPrice !== v.origPrice);
    if (doSitoo && sitooMismatch)
      notes.push(`store price ${sitooMismatch.sitooPrice} differs from online ${sitooMismatch.origPrice} (${sitooMismatch.sku})`);
    if (doSitoo && variants.length && variants.every((v) => v.sitooPrice == null)) notes.push("not sold in the stores");

    products.push({
      groupKey: p.id,
      shopifyProductId: p.id,
      title: p.title,
      handle: p.handle,
      status: p.status,
      inventory: p.totalInventory,
      online,
      notes,
      variants,
    });
  }

  // 3. Wanted SKUs not on Shopify: stores only.
  const unknownSkus: string[] = [];
  const storeOnly = new Map<string, PlannedProduct>();
  for (const sku of wantedSkus) {
    if (covered.has(sku.toUpperCase())) continue;
    const s = sitooOf(sku);
    if (s.sitooPrice == null) {
      // A colourway's size that simply is not anywhere is not worth listing;
      // a SKU somebody pasted is.
      if (looseUpper.has(sku.toUpperCase())) unknownSkus.push(sku);
      continue;
    }
    const g = variantSkuToGroup.get(sku.toUpperCase()) ?? { key: sku, title: sku, sku };
    const row =
      storeOnly.get(g.key) ??
      ({
        groupKey: g.key,
        shopifyProductId: null,
        title: g.title,
        handle: null,
        status: null,
        inventory: null,
        online: null,
        notes: ["stores only — not on Shopify"],
        variants: [],
      } satisfies PlannedProduct);
    row.variants.push({ sku, shopifyVariantId: null, origPrice: null, origCompareAt: null, salePrice: null, ...s });
    storeOnly.set(g.key, row);
  }
  if (doSitoo) products.push(...storeOnly.values());

  products.sort((a, b) => a.title.localeCompare(b.title));
  return {
    products,
    unknownSkus,
    totals: {
      products: products.length,
      onlineApply: products.filter((p) => p.online === "apply").length,
      onlineSkip: products.filter((p) => p.online === "skip").length,
      sitooSkus: products.reduce((n, p) => n + p.variants.filter((v) => v.sitooSalePrice != null).length, 0),
      storeOnly: storeOnly.size,
    },
  };
}

export { money };
