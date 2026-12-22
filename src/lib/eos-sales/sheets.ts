// What the stores need to build the sale on the floor: the round's products
// with picture, discount, full and sale price (the store sheets), and what is
// on the sale but only in the warehouse, to send out (the warehouse list).
// Stock is read live from Loom (cached 10 minutes), not from the last refresh.
import { prisma } from "@/lib/db";
import { loomStockAll, type LoomStock } from "@/lib/loom/stock";
import { sortSizes } from "@/lib/master/size-order";
import { effectivePercent, eosSalePrice } from "./discounts";

/** The round the stores are building for: the asked one, else the next stores round (the live one when none follows). */
export function storesRoundFor(rounds: { number: number }[], storesRound: number | null, asked?: number | null): number | null {
  const nums = rounds.map((r) => r.number).sort((a, b) => a - b);
  if (asked && nums.includes(asked)) return asked;
  if (storesRound == null) return nums[0] ?? null;
  return nums.find((n) => n > storesRound) ?? storesRound;
}

const isWarehouse = (location: string) => /sentrallager/i.test(location);

async function load(saleId: string, asked?: number | null) {
  const sale = await prisma.eosSale.findUnique({ where: { id: saleId }, include: { rounds: { orderBy: { number: "asc" } } } });
  if (!sale) return null;
  const round = storesRoundFor(sale.rounds, sale.storesRound, asked);
  const items = await prisma.eosItem.findMany({
    where: { saleId, excluded: false },
    include: { discounts: { select: { roundId: true, percentOff: true } } },
    orderBy: [{ brand: "asc" }, { title: "asc" }],
  });
  const stock = await loomStockAll();
  const rows = items.map((it) => {
    const by = new Map(it.discounts.map((d) => [d.roundId, d.percentOff]));
    const pct = round == null || it.fullPrice == null ? 0 : effectivePercent(sale.rounds, by, round) ?? 0;
    const prev = round == null || round <= 1 ? 0 : effectivePercent(sale.rounds, by, round - 1) ?? 0;
    const full = it.fullPrice == null ? null : Number(it.fullPrice);
    return {
      it,
      pct,
      prev,
      full,
      salePrice: full == null ? null : eosSalePrice(full, pct, sale.rounding),
      stock: (stock.get(it.colorwayId) ?? stock.get(it.colorwaySku.toUpperCase()) ?? null) as LoomStock | null,
    };
  });
  return { sale, round, rows, readAt: new Date() };
}

export interface SheetCard {
  id: string;
  sku: string;
  title: string;
  brand: string;
  gender: string | null;
  category: string | null;
  imageRef: string | null;
  percent: number;
  /** The previous round's percent: differs = the store reprices it this round. */
  previous: number;
  fullPrice: number;
  salePrice: number;
  /** In the chosen store, else in all stores. */
  qty: number;
  /** Size → qty in the chosen store (or all stores), sizes with stock only. */
  sizes: { size: string; qty: number }[];
}

/** The store sheets: every product discounted in the round that a store holds. */
export async function storeSheet(saleId: string, opts: { round?: number | null; store?: string | null; changedOnly?: boolean }) {
  const d = await load(saleId, opts.round);
  if (!d) return null;
  const labels = await sizeLabels(d.rows.map((r) => r.it.colorwayId));
  const stores = new Set<string>();
  const cards: SheetCard[] = [];
  for (const r of d.rows) {
    for (const s of r.stock?.sizes ?? []) for (const loc of Object.keys(s.byStore)) if (!isWarehouse(loc)) stores.add(loc);
    if (!(r.pct > 0) || r.full == null || r.salePrice == null) continue;
    if (opts.changedOnly && r.pct === r.prev) continue;
    const sizes = (r.stock?.sizes ?? [])
      .map((s) => ({ size: labels.get(s.sku.toUpperCase()) ?? s.sku.split("-").pop() ?? s.sku, qty: opts.store ? s.byStore[opts.store] ?? 0 : s.stores }))
      .filter((s) => s.qty > 0);
    const qty = sizes.reduce((n, s) => n + s.qty, 0);
    if (!qty) continue;
    const order = sortSizes(sizes.map((s) => s.size));
    if (order) sizes.sort((a, b) => order.indexOf(a.size) - order.indexOf(b.size));
    cards.push({
      id: r.it.id,
      sku: r.it.colorwaySku,
      title: r.it.title,
      brand: r.it.brand,
      gender: r.it.gender,
      category: r.it.category,
      imageRef: r.it.imageRef,
      percent: r.pct,
      previous: r.prev,
      fullPrice: r.full,
      salePrice: r.salePrice,
      qty,
      sizes,
    });
  }
  // Some products point at an image path that no longer resolves (old linesheet
  // derivatives) or have none: use the colourway's first real image instead.
  const broken = cards.filter((c) => !/^https:\/\//.test(c.imageRef ?? ""));
  if (broken.length) {
    const ids = new Map(d.rows.filter((r) => broken.some((b) => b.id === r.it.id)).map((r) => [r.it.id, r.it.colorwayId]));
    const cws = await prisma.colorway.findMany({
      where: { id: { in: [...ids.values()] } },
      select: { id: true, media: { where: { mediaType: "IMAGE" }, orderBy: { position: "asc" }, select: { url: true } }, seasonImages: { select: { url: true } } },
    });
    const best = new Map(cws.map((c) => [c.id, [...c.media, ...c.seasonImages].map((m) => m.url).find((u) => /^https:\/\//.test(u)) ?? null]));
    for (const c of broken) c.imageRef = best.get(ids.get(c.id) ?? "") ?? c.imageRef;
  }
  const round = d.sale.rounds.find((x) => x.number === d.round) ?? null;
  return {
    sale: { id: d.sale.id, name: d.sale.name, rounding: d.sale.rounding },
    round: round && { number: round.number, name: round.name ?? `Round ${round.number}`, storesStartsAt: round.storesStartsAt ?? round.startsAt },
    rounds: d.sale.rounds.map((x) => ({ number: x.number, name: x.name ?? `Round ${x.number}` })),
    stores: [...stores].sort(),
    cards,
    readAt: d.readAt,
  };
}

export interface WarehouseRow {
  brand: string;
  gender: string | null;
  category: string | null;
  title: string;
  colorwaySku: string;
  size: string;
  sku: string;
  warehouse: number;
  percent: number;
  fullPrice: number | null;
  salePrice: number | null;
  online: boolean;
}

/**
 * On the sale (discounted in the round or not yet), no stock in any store,
 * stock in the warehouse: one row per size in the warehouse. The opt-in
 * warehouse pool (not added to the sale) is counted, not listed.
 */
export async function warehouseOnly(saleId: string, asked?: number | null) {
  const d = await load(saleId, asked);
  if (!d) return null;
  const pick = d.rows.filter((r) => r.stock && r.stock.stores === 0 && r.stock.warehouse > 0);
  const pool = await prisma.eosItem.count({ where: { saleId, excluded: true, reason: "warehouse" } });
  const labels = await sizeLabels(pick.map((r) => r.it.colorwayId));
  const rows: WarehouseRow[] = [];
  for (const r of pick) {
    const sizes = r.stock!.sizes.filter((s) => s.warehouse > 0).map((s) => ({ ...s, label: labels.get(s.sku.toUpperCase()) ?? s.sku.split("-").pop() ?? s.sku }));
    const order = sortSizes(sizes.map((s) => s.label));
    if (order) sizes.sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
    for (const s of sizes)
      rows.push({
        brand: r.it.brand,
        gender: r.it.gender,
        category: r.it.category,
        title: r.it.title,
        colorwaySku: r.it.colorwaySku,
        size: s.label,
        sku: s.sku,
        warehouse: s.warehouse,
        percent: r.pct,
        fullPrice: r.full,
        salePrice: r.salePrice,
        online: !!r.it.shopifyProductId,
      });
  }
  const round = d.sale.rounds.find((x) => x.number === d.round);
  return { sale: d.sale, round: round ? round.name ?? `Round ${round.number}` : null, products: pick.length, discounted: pick.filter((r) => r.pct > 0).length, pool, rows, readAt: d.readAt };
}

async function sizeLabels(colorwayIds: string[]): Promise<Map<string, string>> {
  if (!colorwayIds.length) return new Map();
  const vs = await prisma.variant.findMany({ where: { colorwayId: { in: colorwayIds } }, select: { variantSku: true, sizeLabel: true } });
  return new Map(vs.map((v) => [v.variantSku.toUpperCase(), v.sizeLabel]));
}
