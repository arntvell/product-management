// Starting and ending flash sales. The cron (`/api/cron/flash-sales`, every 5
// minutes) and the "Start now" / "End now" buttons both come through here.
//
// RESUMABLE BY DESIGN. maxDuration is 300s and a big sale is hundreds of
// Shopify products at ~3 calls each, so a start may take several runs: the
// sale sits in STARTING with some products PENDING, and the next run carries
// on. Each run claims the sale first (`claimedUntil`), so two runs never work
// on the same sale at once.
//
// ENDS BEFORE STARTS. On a calendar of back-to-back days the same product can
// leave one sale at midnight and join the next; ending first means the restore
// sees the sale price it set, not the next sale's.
//
// THE END ONLY UNDOES WHAT THE START DID. A variant is put back only while it
// still carries this sale's price and compare-at; if somebody repriced it
// during the sale, it is left as they set it and reported (KEPT). Tags the
// same: the sale removes only the tags it added and re-adds only those it took.
import { prisma } from "@/lib/db";
import type { FlashSale, Prisma } from "@/generated/prisma/client";
import { shopifyGraphQL } from "@/lib/shopify/client";
import {
  createPricelist,
  createVoucher,
  getVoucher,
  resolveTarget,
  setPricelistItems,
  updatePricelist,
  updateVoucher,
} from "@/lib/sitoo/client";
import { skusInLiveEos } from "@/lib/eos-sales/run";
import { fetchProducts, normalizeSelection, planFlashSale, salePriceOf, selectionIsEmpty, sitooStandardPrices } from "./select";

const CLAIM_MS = 290_000;
const money = (n: number | Prisma.Decimal | null | undefined) => (n == null ? null : Number(n).toFixed(2));

export class FlashSaleError extends Error {}

/** The tag Sitoo matches the voucher to the list on: ^[A-Z0-9_-]{1,16}$. */
export function sitooTagFor(sale: Pick<FlashSale, "id" | "startsAt">): string {
  // The Oslo date: a sale starting at midnight is that day's, not UTC's day before.
  const [y, m, d] = sale.startsAt.toLocaleDateString("en-CA", { timeZone: "Europe/Oslo" }).split("-");
  return `FL-${y.slice(2)}${m}${d}-${sale.id.slice(-4).toUpperCase()}`;
}

function sitooAllowed(): string | null {
  if (resolveTarget() !== "production") return null;
  if (process.env.SITOO_FLASH_ALLOW_PRODUCTION === "yes") return null;
  return (
    "Store prices not changed: set SITOO_FLASH_ALLOW_PRODUCTION=yes to let flash sales create " +
    "price lists and vouchers in Sitoo production (its own switch, like the other Sitoo writers)."
  );
}

async function claim(id: string): Promise<boolean> {
  const now = new Date();
  const r = await prisma.flashSale.updateMany({
    where: { id, OR: [{ claimedUntil: null }, { claimedUntil: { lt: now } }] },
    data: { claimedUntil: new Date(now.getTime() + CLAIM_MS) },
  });
  return r.count === 1;
}

async function release(id: string, data: Prisma.FlashSaleUpdateInput = {}) {
  await prisma.flashSale.update({ where: { id }, data: { ...data, claimedUntil: null } });
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function snapshot(sale: FlashSale): Promise<string> {
  const plan = await planFlashSale({
    selection: normalizeSelection(sale.selection),
    percentOff: sale.percentOff,
    rounding: sale.rounding,
    channels: sale.channels,
  });
  await prisma.$transaction(async (tx) => {
    for (const p of plan.products) {
      const online = p.online === "apply";
      const sitoo = p.variants.some((v) => v.sitooSalePrice != null);
      if (!online && !sitoo && p.online !== "skip") continue;
      await tx.flashSaleProduct.create({
        data: {
          saleId: sale.id,
          shopifyProductId: p.shopifyProductId,
          groupKey: p.groupKey,
          title: p.title,
          handle: p.handle,
          state: online ? "PENDING" : p.online === "skip" ? "SKIPPED" : "STORES",
          note: p.notes.join("; ") || null,
          variants: {
            create: p.variants.map((v) => ({
              sku: v.sku,
              shopifyVariantId: v.shopifyVariantId,
              origPrice: money(v.origPrice),
              origCompareAt: money(v.origCompareAt),
              salePrice: online ? money(v.salePrice) : null,
              sitooPrice: money(v.sitooPrice),
              sitooSalePrice: money(v.sitooSalePrice),
            })),
          },
        },
      });
    }
  }, { timeout: 60_000 });
  const t = plan.totals;
  return `${t.onlineApply} product(s) to mark down online, ${t.onlineSkip} skipped, ${t.sitooSkus} store SKU(s)` +
    (plan.unknownSkus.length ? `; ${plan.unknownSkus.length} pasted SKU(s) not found` : "");
}

async function startSitoo(sale: FlashSale): Promise<Prisma.FlashSaleUpdateInput> {
  if (!sale.channels.includes("SITOO") || sale.sitooVoucherId) return {};
  const blocked = sitooAllowed();
  if (blocked) return { sitooResult: blocked };

  const rows = await prisma.flashSaleVariant.findMany({
    where: { product: { saleId: sale.id }, sitooSalePrice: { not: null } },
    select: { sku: true, sitooSalePrice: true },
  });
  if (!rows.length) return { sitooResult: "No store SKUs to discount." };

  // Sitoo's own spelling of each SKU, which may differ in case from Shopify's.
  const standard = await sitooStandardPrices();
  const items = rows.map((r) => ({
    sku: standard.get(r.sku.toUpperCase())?.sku ?? r.sku,
    moneyprice: Number(r.sitooSalePrice).toFixed(2),
  }));
  const tag = sale.sitooTag ?? sitooTagFor(sale);
  let listId = sale.sitooPricelistId;
  if (!listId) {
    listId = await createPricelist({
      pricelistname: `Flash ${sale.name}`.slice(0, 100),
      pricelistdescription: `Origo flash sale ${sale.id}: ${sale.percentOff}% off`,
      active: true,
      currencycode: "NOK",
      tags: [tag],
    });
    // Recorded at once, so a failure below does not create a second list on retry.
    await prisma.flashSale.update({ where: { id: sale.id }, data: { sitooPricelistId: listId, sitooTag: tag } });
  }
  const failed = await setPricelistItems(listId, items);
  const voucherId = await createVoucher({
    vouchername: `Flash ${sale.name}`.slice(0, 100),
    vouchertype: 400, // PricelistActivate
    pricelisttags: [tag],
    activepos: true,
    // Now, not startsAt: a start that runs a few minutes late should not be
    // dated in the past for nothing, and one started early is started.
    datestart: Math.floor(Date.now() / 1000),
    // The backstop: if the cron never ends it, Sitoo does.
    dateend: Math.floor(sale.endsAt.getTime() / 1000),
    priority: 3,
  });
  // What Sitoo made of it: 10 = active, 20 = planned, 30 = inactive.
  const v = await getVoucher(voucherId).catch(() => null);
  const state = v?.voucherstate === 10 ? "active" : v?.voucherstate === 20 ? "PLANNED (not active yet)" : v?.voucherstate === 30 ? "INACTIVE" : "state unknown";
  return {
    sitooPricelistId: listId,
    sitooVoucherId: voucherId,
    sitooTag: tag,
    sitooResult:
      `Price list ${listId} (${rows.length - failed.length} SKU(s)) and voucher ${voucherId} (${state}) in the stores.` +
      (failed.length ? ` ${failed.length} SKU(s) refused: ${failed.slice(0, 5).map((f) => `${f.sku} ${f.error}`).join("; ")}` : ""),
  };
}

type UserError = { message: string };

async function applyOnline(sale: FlashSale, deadline: number): Promise<{ done: boolean; applied: number; failed: number }> {
  let applied = 0;
  let failed = 0;
  for (;;) {
    if (Date.now() > deadline) return { done: false, applied, failed };
    const batch = await prisma.flashSaleProduct.findMany({
      where: { saleId: sale.id, state: "PENDING" },
      include: { variants: true },
      take: 20,
    });
    if (!batch.length) return { done: true, applied, failed };
    const live = new Map((await fetchProducts(batch.map((b) => b.shopifyProductId!))).map((p) => [p.id, p]));

    for (const row of batch) {
      if (Date.now() > deadline) return { done: false, applied, failed };
      const lp = live.get(row.shopifyProductId!);
      const fail = async (note: string) => {
        failed++;
        await prisma.flashSaleProduct.update({ where: { id: row.id }, data: { state: "FAILED", note } });
      };
      if (!lp) { await fail("no longer on Shopify"); continue; }
      // Re-checked at the moment of writing: the snapshot may be minutes old.
      const md = lp.variants.find((v) => v.compareAtPrice && Number(v.compareAtPrice) > Number(v.price));
      if (md) {
        await prisma.flashSaleProduct.update({
          where: { id: row.id },
          data: { state: "SKIPPED", note: `already marked down online (${md.price}, was ${md.compareAtPrice})` },
        });
        continue;
      }
      const byId = new Map(row.variants.map((v) => [v.shopifyVariantId, v]));
      const updates: { id: string; price: string; compareAtPrice: string }[] = [];
      for (const v of lp.variants) {
        const planned = byId.get(v.id);
        if (!planned?.salePrice) continue;
        // Priced since the snapshot: recompute from the live price.
        const base = Number(v.price);
        if (Number(planned.origPrice) !== base) {
          const sale2 = salePriceOf(base, sale.percentOff, sale.rounding);
          if (!(sale2 > 0 && sale2 < base)) continue;
          await prisma.flashSaleVariant.update({
            where: { id: planned.id },
            data: { origPrice: money(base), origCompareAt: money(v.compareAtPrice ? Number(v.compareAtPrice) : null), salePrice: money(sale2) },
          });
          planned.salePrice = sale2 as unknown as Prisma.Decimal;
        }
        updates.push({ id: v.id, price: Number(planned.salePrice).toFixed(2), compareAtPrice: v.price });
      }
      const tagsAdded = sale.tagsAdd.filter((t) => !lp.tags.includes(t));
      const tagsRemoved = sale.tagsRemove.filter((t) => lp.tags.includes(t));
      try {
        const errs: string[] = [];
        if (updates.length) {
          const r = await shopifyGraphQL<{ productVariantsBulkUpdate: { userErrors: UserError[] } }>(
            `mutation($id: ID!, $v: [ProductVariantsBulkInput!]!) {
               productVariantsBulkUpdate(productId: $id, variants: $v) { userErrors { message } } }`,
            { id: lp.id, v: updates }
          );
          errs.push(...r.productVariantsBulkUpdate.userErrors.map((e) => e.message));
        }
        if (!errs.length && tagsAdded.length) {
          const r = await shopifyGraphQL<{ tagsAdd: { userErrors: UserError[] } }>(
            `mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`,
            { id: lp.id, t: tagsAdded }
          );
          errs.push(...r.tagsAdd.userErrors.map((e) => e.message));
        }
        if (!errs.length && tagsRemoved.length) {
          const r = await shopifyGraphQL<{ tagsRemove: { userErrors: UserError[] } }>(
            `mutation($id: ID!, $t: [String!]!) { tagsRemove(id: $id, tags: $t) { userErrors { message } } }`,
            { id: lp.id, t: tagsRemoved }
          );
          errs.push(...r.tagsRemove.userErrors.map((e) => e.message));
        }
        if (errs.length) { await fail(errs.join("; ")); continue; }
        applied++;
        await prisma.flashSaleProduct.update({
          where: { id: row.id },
          data: { state: updates.length ? "APPLIED" : "SKIPPED", tagsAdded, tagsRemoved, ...(updates.length ? {} : { note: "nothing to mark down" }) },
        });
      } catch (err) {
        await fail(err instanceof Error ? err.message : String(err));
      }
    }
  }
}

export async function startSale(id: string, deadline: number, opts: { force?: boolean } = {}): Promise<string> {
  if (!(await claim(id))) return "busy — another run is working on this sale";
  let sale = await prisma.flashSale.findUniqueOrThrow({ where: { id } });
  try {
    if (!["SCHEDULED", "STARTING", ...(opts.force ? ["DRAFT"] : [])].includes(sale.state)) {
      await release(id);
      return `not started: sale is ${sale.state.toLowerCase()}`;
    }
    if (sale.endsAt <= new Date()) {
      await release(id, { state: "ENDED", endedAt: new Date(), lastResult: "Its window passed before it started; nothing was changed." });
      return "window passed";
    }
    let summary = sale.lastResult ?? "";
    if (sale.state !== "STARTING" && selectionIsEmpty(normalizeSelection(sale.selection))) {
      await release(id);
      return "not started: no products chosen";
    }
    if (sale.state !== "STARTING") {
      summary = await snapshot(sale);
      sale = await prisma.flashSale.update({
        where: { id },
        data: { state: "STARTING", startedAt: new Date(), lastResult: `Starting: ${summary}` },
      });
    }
    let sitoo: Prisma.FlashSaleUpdateInput = {};
    try {
      sitoo = await startSitoo(sale);
    } catch (err) {
      sitoo = { sitooResult: `Stores FAILED: ${err instanceof Error ? err.message : String(err)}` };
    }
    const online = sale.channels.includes("SHOPIFY") ? await applyOnline(sale, deadline) : { done: true, applied: 0, failed: 0 };
    const counts = await prisma.flashSaleProduct.groupBy({ by: ["state"], where: { saleId: id }, _count: true });
    const tally = counts.map((c) => `${c._count} ${c.state.toLowerCase()}`).join(", ");
    await release(id, {
      ...sitoo,
      ...(online.done ? { state: "LIVE" } : {}),
      lastResult: online.done ? `Live. Online: ${tally}.` : `Starting (continues next run). Online so far: ${tally}.`,
    });
    return online.done ? "live" : "continuing";
  } catch (err) {
    await release(id, { lastResult: `Start failed: ${err instanceof Error ? err.message : String(err)}` });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// End
// ---------------------------------------------------------------------------

async function endSitoo(sale: FlashSale): Promise<Prisma.FlashSaleUpdateInput> {
  if (!sale.sitooVoucherId && !sale.sitooPricelistId) return {};
  const done: string[] = [];
  // Both switched off: the voucher stops activating the list, and the list is
  // inactive in its own right, so neither alone has to be the one that works.
  if (sale.sitooVoucherId) {
    await updateVoucher(sale.sitooVoucherId, { activepos: false, dateend: Math.floor(Date.now() / 1000) });
    done.push(`voucher ${sale.sitooVoucherId} off`);
  }
  if (sale.sitooPricelistId) {
    await updatePricelist(sale.sitooPricelistId, { active: false });
    done.push(`price list ${sale.sitooPricelistId} inactive`);
  }
  return { sitooResult: `Ended in the stores: ${done.join(", ")}.` };
}

async function restoreOnline(sale: FlashSale, deadline: number): Promise<{ done: boolean }> {
  for (;;) {
    if (Date.now() > deadline) return { done: false };
    const batch = await prisma.flashSaleProduct.findMany({
      where: { saleId: sale.id, state: "APPLIED" },
      include: { variants: true },
      take: 20,
    });
    if (!batch.length) return { done: true };
    const live = new Map((await fetchProducts(batch.map((b) => b.shopifyProductId!))).map((p) => [p.id, p]));
    for (const row of batch) {
      if (Date.now() > deadline) return { done: false };
      const lp = live.get(row.shopifyProductId!);
      if (!lp) {
        await prisma.flashSaleProduct.update({ where: { id: row.id }, data: { state: "RESTORED", note: "gone from Shopify" } });
        continue;
      }
      const byId = new Map(row.variants.map((v) => [v.shopifyVariantId, v]));
      const updates: { id: string; price: string; compareAtPrice: string | null }[] = [];
      const kept: string[] = [];
      for (const v of lp.variants) {
        const planned = byId.get(v.id);
        if (!planned?.salePrice) continue;
        const ours = Number(v.price) === Number(planned.salePrice) && Number(v.compareAtPrice) === Number(planned.origPrice);
        if (!ours) {
          // Nothing to do if it is already back at its original price.
          if (Number(v.price) !== Number(planned.origPrice)) kept.push(`${v.sku} at ${v.price}`);
          continue;
        }
        updates.push({ id: v.id, price: Number(planned.origPrice).toFixed(2), compareAtPrice: money(planned.origCompareAt) });
      }
      try {
        const errs: string[] = [];
        if (updates.length) {
          const r = await shopifyGraphQL<{ productVariantsBulkUpdate: { userErrors: UserError[] } }>(
            `mutation($id: ID!, $v: [ProductVariantsBulkInput!]!) {
               productVariantsBulkUpdate(productId: $id, variants: $v) { userErrors { message } } }`,
            { id: lp.id, v: updates }
          );
          errs.push(...r.productVariantsBulkUpdate.userErrors.map((e) => e.message));
        }
        const removeAgain = row.tagsAdded.filter((t) => lp.tags.includes(t));
        const addBack = row.tagsRemoved.filter((t) => !lp.tags.includes(t));
        if (!errs.length && removeAgain.length) {
          const r = await shopifyGraphQL<{ tagsRemove: { userErrors: UserError[] } }>(
            `mutation($id: ID!, $t: [String!]!) { tagsRemove(id: $id, tags: $t) { userErrors { message } } }`,
            { id: lp.id, t: removeAgain }
          );
          errs.push(...r.tagsRemove.userErrors.map((e) => e.message));
        }
        if (!errs.length && addBack.length) {
          const r = await shopifyGraphQL<{ tagsAdd: { userErrors: UserError[] } }>(
            `mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`,
            { id: lp.id, t: addBack }
          );
          errs.push(...r.tagsAdd.userErrors.map((e) => e.message));
        }
        await prisma.flashSaleProduct.update({
          where: { id: row.id },
          data: errs.length
            ? // Terminal, so it cannot hold up the run (and the next sale's
              // start) by being retried until the deadline. Shown on the page.
              { state: "RESTORE_FAILED", note: `restore failed: ${errs.join("; ")}` }
            : {
                state: kept.length ? "KEPT" : "RESTORED",
                note: kept.length ? `repriced during the sale, left as is: ${kept.join(", ")}` : row.note,
              },
        });
      } catch (err) {
        await prisma.flashSaleProduct.update({
          where: { id: row.id },
          data: { note: `restore failed: ${err instanceof Error ? err.message : String(err)}` },
        });
        // A transient failure should not spin this loop until the deadline.
        return { done: false };
      }
    }
  }
}

export async function endSale(id: string, deadline: number): Promise<string> {
  if (!(await claim(id))) return "busy — another run is working on this sale";
  let sale = await prisma.flashSale.findUniqueOrThrow({ where: { id } });
  try {
    if (!["LIVE", "STARTING", "ENDING"].includes(sale.state)) {
      await release(id);
      return `not ended: sale is ${sale.state.toLowerCase()}`;
    }
    if (sale.state !== "ENDING") sale = await prisma.flashSale.update({ where: { id }, data: { state: "ENDING" } });
    let sitoo: Prisma.FlashSaleUpdateInput = {};
    try {
      sitoo = await endSitoo(sale);
    } catch (err) {
      sitoo = { sitooResult: `Ending in the stores FAILED: ${err instanceof Error ? err.message : String(err)}` };
    }
    // Products still PENDING were never marked down: nothing to restore.
    await prisma.flashSaleProduct.updateMany({ where: { saleId: id, state: "PENDING" }, data: { state: "SKIPPED", note: "sale ended before it reached this product" } });
    const online = await restoreOnline(sale, deadline);
    const counts = await prisma.flashSaleProduct.groupBy({ by: ["state"], where: { saleId: id }, _count: true });
    const tally = counts.map((c) => `${c._count} ${c.state.toLowerCase()}`).join(", ");
    await release(id, {
      ...sitoo,
      ...(online.done ? { state: "ENDED", endedAt: new Date() } : {}),
      lastResult: online.done ? `Ended. Online: ${tally}.` : `Ending (continues next run). Online: ${tally}.`,
    });
    return online.done ? "ended" : "continuing";
  } catch (err) {
    await release(id, { lastResult: `End failed: ${err instanceof Error ? err.message : String(err)}` });
    throw err;
  }
}

/** The cron: end what is due, then start what is due, within one budget. */
export async function runDue(budgetMs = 250_000): Promise<{ id: string; name: string; action: string; result: string }[]> {
  const deadline = Date.now() + budgetMs;
  const now = new Date();
  const out: { id: string; name: string; action: string; result: string }[] = [];
  const toEnd = await prisma.flashSale.findMany({
    where: { OR: [{ state: "ENDING" }, { state: { in: ["LIVE", "STARTING"] }, endsAt: { lte: now } }] },
    orderBy: { endsAt: "asc" },
  });
  for (const s of toEnd) {
    if (Date.now() > deadline) break;
    try {
      out.push({ id: s.id, name: s.name, action: "end", result: await endSale(s.id, deadline) });
    } catch (err) {
      out.push({ id: s.id, name: s.name, action: "end", result: `failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  const toStart = await prisma.flashSale.findMany({
    where: { OR: [{ state: "STARTING" }, { state: "SCHEDULED", startsAt: { lte: now } }] },
    orderBy: { startsAt: "asc" },
  });
  for (const s of toStart) {
    if (Date.now() > deadline) break;
    try {
      out.push({ id: s.id, name: s.name, action: "start", result: await startSale(s.id, deadline) });
    } catch (err) {
      out.push({ id: s.id, name: s.name, action: "start", result: `failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  // Live sales whose stores part has not happened yet.
  const sitooPending = await prisma.flashSale.findMany({
    where: { state: "LIVE", sitooVoucherId: null, channels: { has: "SITOO" }, endsAt: { gt: new Date() } },
  });
  for (const s of sitooPending) {
    if (Date.now() > deadline) break;
    try {
      out.push({ id: s.id, name: s.name, action: "stores", result: await retrySitoo(s.id) });
    } catch (err) {
      out.push({ id: s.id, name: s.name, action: "stores", result: `failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return out;
}

/**
 * SKUs a live flash sale OR end-of-season sale has marked down online — pushes
 * leave their price alone. The name predates the end-of-season sale; both
 * callers (push-shopify, shopify-update) need the same answer for either.
 */
export async function skusInLiveFlashSale(skus: string[]): Promise<Set<string>> {
  if (!skus.length) return new Set();
  const [flash, eos] = await Promise.all([skusInFlashOnly(skus), skusInLiveEos(skus)]);
  return new Set([...flash, ...eos]);
}

export async function skusInFlashOnly(skus: string[]): Promise<Set<string>> {
  const rows = await prisma.flashSaleVariant.findMany({
    where: {
      sku: { in: skus, mode: "insensitive" },
      salePrice: { not: null },
      product: { state: "APPLIED", sale: { state: { in: ["STARTING", "LIVE", "ENDING"] } } },
    },
    select: { sku: true },
  });
  return new Set(rows.map((r) => r.sku.toUpperCase()));
}

/** Stores not reached at the start (Sitoo down, switch not yet set): try again. */
export async function retrySitoo(id: string): Promise<string> {
  if (!(await claim(id))) return "busy";
  const sale = await prisma.flashSale.findUniqueOrThrow({ where: { id } });
  try {
    if (sale.state !== "LIVE" || sale.sitooVoucherId || !sale.channels.includes("SITOO") || sale.endsAt <= new Date()) {
      await release(id);
      return "nothing to retry";
    }
    let data: Prisma.FlashSaleUpdateInput;
    try {
      data = await startSitoo(sale);
    } catch (err) {
      data = { sitooResult: `Stores FAILED (retrying): ${err instanceof Error ? err.message : String(err)}` };
    }
    await release(id, data);
    return String(data.sitooResult ?? "");
  } catch (err) {
    await release(id);
    throw err;
  }
}
