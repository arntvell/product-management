// Building and refreshing a sale's set-list.
//
// A refresh ADDS newly eligible products and updates the facts (stock, sales,
// price, image) of those already on it. It never touches what people set:
// discounts and "excluded" stay. A product that is no longer eligible is
// marked stale rather than removed, so its discounts are not lost and anything
// already pushed for it is still restored at the end.
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { eosCandidates, type EosCandidate } from "./eligible";
import { unitsSold } from "@/lib/flash-sales/sales";

const money = (n: number | null) => (n == null ? null : n.toFixed(2));

function itemData(c: EosCandidate) {
  return {
    colorwaySku: c.colorwaySku,
    title: c.title,
    brand: c.brand,
    season: c.season,
    category: c.category,
    gender: c.gender,
    currentPercent: c.currentPercent,
    imageRef: c.imageRef,
    fullPrice: money(c.fullPrice),
    shopifyProductId: c.shopifyProductId,
    storeStock: c.storeStock,
    warehouseStock: c.warehouseStock,
    soldStores: c.soldStores,
    soldOnline: c.soldOnline,
  };
}

export async function refreshItems(
  saleId: string,
  opts: { extraIds?: string[] } = {}
): Promise<{ added: number; updated: number; stale: number; salesError: string | null }> {
  const sale = await prisma.eosSale.findUniqueOrThrow({ where: { id: saleId }, select: { createdAt: true, salesDays: true } });
  const existing = await prisma.eosItem.findMany({
    where: { saleId },
    select: { id: true, colorwayId: true, reason: true, stale: true, appliedPercent: true, variants: { select: { sku: true } } },
  });
  const manualIds = existing.filter((e) => e.reason === "manual").map((e) => e.colorwayId);
  const { rows, salesError } = await eosCandidates([...manualIds, ...(opts.extraIds ?? [])], sale.createdAt, sale.salesDays);
  const byCw = new Map(existing.map((e) => [e.colorwayId, e]));
  const seen = new Set(rows.map((c) => c.colorwayId));

  // In bulk: one row at a time took 5.5 minutes for 886 products against the
  // remote database (2026-12-21), past the 300 s a request may run.
  // New products: two createMany calls, with ids made here so sizes can point at them.
  const fresh = rows.filter((c) => !byCw.has(c.colorwayId));
  const ids = new Map(fresh.map((c) => [c.colorwayId, randomUUID()]));
  for (let i = 0; i < fresh.length; i += 500) {
    await prisma.eosItem.createMany({
      // Warehouse-only products come in taken off: offered, not added.
      data: fresh.slice(i, i + 500).map((c) => ({ id: ids.get(c.colorwayId)!, saleId, colorwayId: c.colorwayId, reason: c.reason, excluded: c.reason === "warehouse", ...itemData(c) })),
      skipDuplicates: true,
    });
  }
  const newSizes = [
    ...fresh.flatMap((c) => c.skus.map((sku) => ({ itemId: ids.get(c.colorwayId)!, sku }))),
    // Sizes added to products already on the list.
    ...rows.flatMap((c) => {
      const ex = byCw.get(c.colorwayId);
      if (!ex) return [];
      const have = new Set(ex.variants.map((v) => v.sku.toUpperCase()));
      return c.skus.filter((s) => !have.has(s.toUpperCase())).map((sku) => ({ itemId: ex.id, sku }));
    }),
  ];
  for (let i = 0; i < newSizes.length; i += 2000) await prisma.eosVariant.createMany({ data: newSizes.slice(i, i + 2000), skipDuplicates: true });

  // Products already on the list: facts refreshed in one UPDATE … FROM unnest per batch.
  // A manual item keeps "manual" (somebody put it there on purpose); once pushed,
  // the full price is frozen — every round is off the same base.
  const upd = rows.filter((c) => byCw.has(c.colorwayId));
  for (let i = 0; i < upd.length; i += 500) {
    const b = upd.slice(i, i + 500);
    const col = <T,>(f: (c: EosCandidate) => T) => b.map(f);
    await prisma.$executeRaw`
      UPDATE "EosItem" AS e SET
        "colorwaySku" = v.sku, "title" = v.title, "brand" = v.brand, "season" = v.season, "category" = v.category, "gender" = v.gender, "currentPercent" = v.cur,
        "imageRef" = v.image, "shopifyProductId" = v.gid,
        "storeStock" = v.ss, "warehouseStock" = v.ws, "soldStores" = v.so, "soldOnline" = v.sn,
        "fullPrice" = CASE WHEN e."appliedPercent" IS NULL THEN v.fullp ELSE e."fullPrice" END,
        "reason" = CASE WHEN e."reason" = 'manual' THEN e."reason" ELSE v.reason END,
        -- A warehouse-only product still waiting in the pool joins the sale by
        -- itself once it qualifies (stock reaches a store, or a SALE tag).
        "excluded" = CASE WHEN e."reason" = 'warehouse' AND e."excluded" AND v.reason IN ('stores', 'sale-tag') THEN false ELSE e."excluded" END,
        "stale" = false
      FROM unnest(
        ${col((c) => byCw.get(c.colorwayId)!.id)}::text[], ${col((c) => c.colorwaySku)}::text[], ${col((c) => c.title)}::text[],
        ${col((c) => c.brand)}::text[], ${col((c) => c.season)}::text[], ${col((c) => c.category)}::text[],
        ${col((c) => c.imageRef)}::text[], ${col((c) => c.shopifyProductId)}::text[],
        ${col((c) => c.storeStock)}::int[], ${col((c) => c.warehouseStock)}::int[], ${col((c) => c.soldStores)}::int[], ${col((c) => c.soldOnline)}::int[],
        ${col((c) => c.fullPrice)}::numeric[], ${col((c) => c.reason)}::text[],
        ${col((c) => c.gender)}::text[], ${col((c) => c.currentPercent)}::int[]
      ) AS v(id, sku, title, brand, season, category, image, gid, ss, ws, so, sn, fullp, reason, gender, cur)
      WHERE e."id" = v.id`;
  }
  const added = fresh.length;
  const updated = upd.length;
  const goneIds = existing.filter((e) => !seen.has(e.colorwayId) && !e.stale).map((e) => e.id);
  if (goneIds.length) await prisma.eosItem.updateMany({ where: { id: { in: goneIds } }, data: { stale: true } });
  await prisma.eosSale.update({ where: { id: saleId }, data: { candidatesAt: new Date() } });
  return { added, updated, stale: goneIds.length, salesError };
}

/**
 * Re-count units sold for every product over the sale's window — what changing
 * the window does. Sales only: stock, prices and discounts are not touched.
 */
export async function refreshSales(saleId: string): Promise<{ updated: number }> {
  const sale = await prisma.eosSale.findUniqueOrThrow({ where: { id: saleId }, select: { salesDays: true } });
  const sold = await unitsSold(sale.salesDays);
  const items = await prisma.eosItem.findMany({ where: { saleId }, select: { id: true, variants: { select: { sku: true } } } });
  const sum = (m: Map<string, number>, skus: string[]) => skus.reduce((n, s) => n + (m.get(s.toUpperCase()) ?? 0), 0);
  for (let i = 0; i < items.length; i += 1000) {
    const b = items.slice(i, i + 1000);
    const skus = b.map((it) => it.variants.map((v) => v.sku));
    await prisma.$executeRaw`
      UPDATE "EosItem" AS e SET "soldStores" = v.so, "soldOnline" = v.sn
      FROM unnest(${b.map((it) => it.id)}::text[], ${skus.map((s) => sum(sold.stores, s))}::int[], ${skus.map((s) => sum(sold.online, s))}::int[]) AS v(id, so, sn)
      WHERE e."id" = v.id`;
  }
  return { updated: items.length };
}
