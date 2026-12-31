// Putting an end-of-season sale into the shops, moving it from round to round,
// and taking it out again. The cron (`/api/cron/eos-sales`, every 5 minutes)
// and the buttons on the set-list both come through here.
//
// SYNC, NOT START/END PER ROUND. A round change reprices in place: each product
// goes from what was last pushed (`appliedPercent`) to what the live round says
// (carry forward). Prices never bounce back to full between rounds. Full prices
// come back only when the whole sale ends.
//
// BASE: each channel's own full price. Online, Shopify's (compare-at when the
// product is already reduced); in the stores, the Sitoo Standard price. Origio's
// MSRP is not used: on 2026-12-21 it disagreed with the shops on 481 online sizes
// and 723 till SKUs (Paraboot Valley 5,500 in both shops, 4,699 in Origio).
//
// ONLINE: price = full × (1 − %), compareAtPrice = full. A size already
// cheaper than that (an earlier, deeper markdown) is left at its price: a sale
// never raises one. What Shopify held
// before the sale first touched a size is recorded once (`origPrice`,
// `origCompareAt`) and put back at the end — a product that was already
// reduced before goes back to that reduced price. A size somebody repriced
// during the sale (live price no longer what we set) is left alone (KEPT).
//
// STORES: one Sitoo price list and one PricelistActivate voucher (type 400) for
// the whole sale, as past seasonal sales ran. Each sync re-sends the list. The
// client cannot delete a list item, so a product taken off the sale is sent at
// its full price instead — no discount, same effect. Its own production switch,
// SITOO_EOS_ALLOW_PRODUCTION.
//
// RESUMABLE AND CLAIMED, like flash sales: a big sync spans several runs, and a
// claim keeps two runs off one sale.
import { prisma } from "@/lib/db";
import type { EosSale, Prisma } from "@/generated/prisma/client";
import { shopifyGraphQL } from "@/lib/shopify/client";
import { createPricelist, createVoucher, getVoucher, resolveTarget, setPricelistItems, updatePricelist, updateVoucher } from "@/lib/sitoo/client";
import { fetchProducts, sitooStandardPrices, type LiveProduct } from "@/lib/flash-sales/select";
import { channelRounds, effectivePercent, eosSalePrice, planVariant, resolvePending, roundStateFor } from "./discounts";
import { skusInFlashOnly } from "@/lib/flash-sales/run";

const CLAIM_MS = 290_000;
const CONCURRENCY = 4;
const money = (n: number | Prisma.Decimal | null | undefined) => (n == null ? null : Number(n).toFixed(2));
type UserError = { message: string };

export function sitooTagForEos(sale: Pick<EosSale, "id">): string {
  return `EOS-${sale.id.slice(-8).toUpperCase()}`;
}

function sitooAllowed(): string | null {
  if (resolveTarget() !== "production") return null;
  if (process.env.SITOO_EOS_ALLOW_PRODUCTION === "yes") return null;
  return (
    "Store prices not changed: set SITOO_EOS_ALLOW_PRODUCTION=yes to let end-of-season sales write " +
    "a price list and voucher in Sitoo production (its own switch, like the other Sitoo writers)."
  );
}

async function claim(id: string): Promise<boolean> {
  const now = new Date();
  const r = await prisma.eosSale.updateMany({
    where: { id, OR: [{ claimedUntil: null }, { claimedUntil: { lt: now } }] },
    data: { claimedUntil: new Date(now.getTime() + CLAIM_MS) },
  });
  return r.count === 1;
}

async function release(id: string, data: Prisma.EosSaleUpdateInput = {}) {
  await prisma.eosSale.update({ where: { id }, data: { ...data, claimedUntil: null } });
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

type ItemRow = Prisma.EosItemGetPayload<{ include: { variants: true; discounts: true } }>;

/** The percent every item should be at now: the live round's, carried forward. 0 = full price. */
/**
 * The percent every item should be at now, per channel: each channel's live
 * round, carried forward. 0 = full price. Online and the stores can be in
 * different rounds (round 1 launching online first).
 */
async function targets(saleId: string): Promise<{
  items: ItemRow[];
  online: Map<string, number>;
  stores: Map<string, number>;
  onlineRound: number | null;
  storesRound: number | null;
}> {
  const sale = await prisma.eosSale.findUniqueOrThrow({ where: { id: saleId }, select: { onlineRound: true, storesRound: true } });
  const rounds = await prisma.eosRound.findMany({ where: { saleId }, select: { id: true, number: true } });
  const items = await prisma.eosItem.findMany({ where: { saleId }, include: { variants: true, discounts: true } });
  const online = new Map<string, number>();
  const stores = new Map<string, number>();
  for (const it of items) {
    const by = new Map(it.discounts.map((d) => [d.roundId, d.percentOff]));
    const at = (n: number | null) => (n == null || it.excluded || it.fullPrice == null ? 0 : effectivePercent(rounds, by, n) ?? 0);
    online.set(it.id, at(sale.onlineRound));
    stores.set(it.id, at(sale.storesRound));
  }
  return { items, online, stores, onlineRound: sale.onlineRound, storesRound: sale.storesRound };
}

/** Items whose shop prices are not where the live round wants them. */
export function pendingItems<T extends { id: string; appliedPercent: number | null; pushState: string | null }>(items: T[], target: Map<string, number>): T[] {
  return items.filter((it) => {
    const t = target.get(it.id) ?? 0;
    const applied = it.appliedPercent ?? 0;
    if (it.pushState === "FAILED") return true;
    return t !== applied;
  });
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

/** Thrown when the stores cannot be written: the sync request stays open and is retried. */
class StoresBlocked extends Error {}

/**
 * The store sale price for one size: the set-list's price (its full price less
 * the discount), so the tills match what the list shows — even where the till's
 * own full price differs. Never above a price this sale already sent (a sale
 * price only goes down within one sale; earlier sales' prices don't count), and
 * null when it would not be below the till's own full price (nothing to mark down).
 */
export function storeSalePrice(o: { listFull: number | null; tillFull: number; pct: number; rounding: number; lastSent: number | null }): number | null {
  if (!(o.pct > 0) || !(o.tillFull > 0)) return null;
  let p = eosSalePrice(o.listFull ?? o.tillFull, o.pct, o.rounding);
  if (o.lastSent != null && o.lastSent > 0 && p > o.lastSent) p = o.lastSent;
  return p > 0 && p < o.tillFull ? p : null;
}

async function syncSitoo(sale: EosSale, items: ItemRow[], target: Map<string, number>): Promise<Prisma.EosSaleUpdateInput> {
  if (!sale.channels.includes("SITOO")) return {};
  const blocked = sitooAllowed();
  // Not a quiet skip: online would go on sale while the tills stay at full price.
  if (blocked) throw new StoresBlocked(blocked);

  const standard = await sitooStandardPrices(true);
  // A live flash sale has its own price list for these: two lists at the same
  // priority on one SKU is a coin toss at the till. They join when it ends.
  const inFlash = await skusInFlashOnly(items.flatMap((it) => it.variants.map((v) => v.sku)));
  const send: { sku: string; moneyprice: string; variantId: string; sale: number | null }[] = [];
  for (const it of items) {
    const pct = target.get(it.id) ?? 0;
    for (const v of it.variants) {
      const st = standard.get(v.sku.toUpperCase());
      if (!st) continue;
      if (inFlash.has(v.sku.toUpperCase()) && v.sitooSalePrice == null) continue;
      if (pct > 0 && st.price > 0) {
        const p = storeSalePrice({ listFull: it.fullPrice == null ? null : Number(it.fullPrice), tillFull: st.price, pct, rounding: sale.rounding, lastSent: v.sitooSalePrice == null ? null : Number(v.sitooSalePrice) });
        if (p != null) {
          send.push({ sku: st.sku, moneyprice: p.toFixed(2), variantId: v.id, sale: p });
          continue;
        }
      }
      // Off the sale (or a sale price that would not be below the till's): if it
      // is in our list, put it back at the till's own price.
      if (v.sitooSalePrice != null) send.push({ sku: st.sku, moneyprice: st.price.toFixed(2), variantId: v.id, sale: null });
    }
  }
  if (!send.length && !sale.sitooPricelistId) return { sitooResult: "No store SKUs to discount yet." };

  const tag = sale.sitooTag ?? sitooTagForEos(sale);
  let listId = sale.sitooPricelistId;
  if (!listId) {
    listId = await createPricelist({
      pricelistname: `EOS ${sale.name}`.slice(0, 100),
      pricelistdescription: `Origo end-of-season sale ${sale.id}`,
      active: true,
      currencycode: "NOK",
      tags: [tag],
    });
    await prisma.eosSale.update({ where: { id: sale.id }, data: { sitooPricelistId: listId, sitooTag: tag } });
  }
  const failed = await setPricelistItems(listId, send.map(({ sku, moneyprice }) => ({ sku, moneyprice })));
  const failedSkus = new Set(failed.map((f) => f.sku.toUpperCase()));
  for (let i = 0; i < send.length; i += 200) {
    await prisma.$transaction(
      send.slice(i, i + 200).filter((s) => !failedSkus.has(s.sku.toUpperCase()))
        .map((s) => prisma.eosVariant.update({ where: { id: s.variantId }, data: { sitooSalePrice: money(s.sale) } }))
    );
  }
  let voucherId = sale.sitooVoucherId;
  if (!voucherId) {
    voucherId = await createVoucher({
      vouchername: `EOS ${sale.name}`.slice(0, 100),
      vouchertype: 400, // PricelistActivate
      pricelisttags: [tag],
      activepos: true,
      datestart: Math.floor(Date.now() / 1000),
      // The backstop: if the cron never ends it, Sitoo does.
      dateend: sale.endsAt ? Math.floor(sale.endsAt.getTime() / 1000) : null,
      priority: 3,
    });
    await prisma.eosSale.update({ where: { id: sale.id }, data: { sitooVoucherId: voucherId } });
  }
  const v = await getVoucher(voucherId).catch(() => null);
  const state = v?.voucherstate === 10 ? "active" : v?.voucherstate === 20 ? "PLANNED (not active yet)" : v?.voucherstate === 30 ? "INACTIVE" : "state unknown";
  const onSale = send.filter((s) => s.sale != null).length;
  return {
    sitooPricelistId: listId,
    sitooVoucherId: voucherId,
    sitooTag: tag,
    sitooResult:
      `Price list ${listId}: ${onSale} SKU(s) discounted, ${send.length - onSale} put back to full; voucher ${voucherId} (${state}).` +
      (inFlash.size ? ` ${inFlash.size} SKU(s) in a live flash sale join when it ends.` : "") +
      (failed.length ? ` ${failed.length} SKU(s) refused: ${failed.slice(0, 5).map((f) => `${f.sku} ${f.error}`).join("; ")}` : ""),
  };
}

// ---------------------------------------------------------------------------
// Online
// ---------------------------------------------------------------------------

/**
 * Prices first, then tags. Price and tag errors are kept apart: a refused tag
 * must not undo the record of a price Shopify did take.
 */
async function shopifyWrite(
  lp: LiveProduct,
  updates: { id: string; price: string; compareAtPrice: string | null }[],
  add: string[],
  remove: string[]
): Promise<{ priceErrs: string[]; tagErrs: string[] }> {
  const priceErrs: string[] = [];
  const tagErrs: string[] = [];
  if (updates.length) {
    const r = await shopifyGraphQL<{ productVariantsBulkUpdate: { userErrors: UserError[] } }>(
      `mutation($id: ID!, $v: [ProductVariantsBulkInput!]!) {
         productVariantsBulkUpdate(productId: $id, variants: $v) { userErrors { message } } }`,
      { id: lp.id, v: updates }
    );
    priceErrs.push(...r.productVariantsBulkUpdate.userErrors.map((e) => e.message));
  }
  if (priceErrs.length) return { priceErrs, tagErrs };
  try {
    if (add.length) {
      const r = await shopifyGraphQL<{ tagsAdd: { userErrors: UserError[] } }>(
        `mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`,
        { id: lp.id, t: add }
      );
      tagErrs.push(...r.tagsAdd.userErrors.map((e) => e.message));
    }
    if (remove.length) {
      const r = await shopifyGraphQL<{ tagsRemove: { userErrors: UserError[] } }>(
        `mutation($id: ID!, $t: [String!]!) { tagsRemove(id: $id, tags: $t) { userErrors { message } } }`,
        { id: lp.id, t: remove }
      );
      tagErrs.push(...r.tagsRemove.userErrors.map((e) => e.message));
    }
  } catch (err) {
    tagErrs.push(err instanceof Error ? err.message : String(err));
  }
  return { priceErrs, tagErrs };
}

/** Move one product online to `pct` (0 = back to what it was before the sale). */
async function syncOneOnline(sale: EosSale, it: ItemRow, pct: number, lp: LiveProduct | undefined): Promise<Prisma.EosItemUpdateInput> {
  if (!it.shopifyProductId) return { appliedPercent: pct, pushState: "SKIPPED", pushNote: "not on Shopify — stores only" };
  if (!lp) return { appliedPercent: pct, pushState: "SKIPPED", pushNote: "not found on Shopify" };
  // A live flash sale owns these prices; marking down on top would record the
  // flash price as the original. Retried with the next push.
  const liveSkus = lp.variants.map((v) => v.sku).filter((x): x is string => !!x);
  if (pct > 0 && (await skusInFlashOnly(liveSkus)).size)
    return { pushState: "FAILED", pushNote: "in a live flash sale — push again after it ends" };

  const bySku = new Map(it.variants.map((v) => [v.sku.toUpperCase(), v]));
  // Sizes Shopify sells that the master does not hold are discounted too.
  for (const lv of lp.variants) {
    if (!lv.sku || bySku.has(lv.sku.toUpperCase())) continue;
    const rec = await prisma.eosVariant.upsert({
      where: { itemId_sku: { itemId: it.id, sku: lv.sku } },
      create: { itemId: it.id, sku: lv.sku, shopifyVariantId: lv.id },
      update: {},
    });
    bySku.set(lv.sku.toUpperCase(), rec);
  }
  const updates: { id: string; price: string; compareAtPrice: string | null }[] = [];
  /** Written before the mutation (originals + the price in flight). */
  const ahead: { id: string; data: Prisma.EosVariantUpdateInput }[] = [];
  /** Written once Shopify has taken the prices. */
  const confirm: { id: string; data: Prisma.EosVariantUpdateInput }[] = [];
  const kept: string[] = [];
  const notes: string[] = [];
  let onSaleAfter = false;
  const num = (d: Prisma.Decimal | null) => (d == null ? null : Number(d));
  for (const lv of lp.variants) {
    const rec = lv.sku ? bySku.get(lv.sku.toUpperCase()) : undefined;
    if (!rec) continue;
    const livePrice = Number(lv.price);
    // A write a dead run left in flight: did it land?
    const settled = resolvePending(
      { origPrice: num(rec.origPrice), origCompareAt: num(rec.origCompareAt), salePrice: num(rec.salePrice), pendingPrice: num(rec.pendingPrice), pendingRestore: rec.pendingRestore },
      livePrice
    );
    const hadPending = rec.pendingPrice != null;
    const settle = { salePrice: money(settled.salePrice), pendingPrice: null, pendingRestore: false };
    const plan = planVariant(
      settled,
      { price: livePrice, compareAtPrice: lv.compareAtPrice ? Number(lv.compareAtPrice) : null },
      pct,
      // Online, the base is the shop's own full price (compare-at when it is
      // already reduced) — Origio's MSRP disagrees with the shops on ~500 sizes.
      null,
      sale.rounding
    );
    if (plan.kind === "kept") {
      kept.push(`${lv.sku} at ${lv.price}`);
      if (plan.release) confirm.push({ id: rec.id, data: { salePrice: null, pendingPrice: null, pendingRestore: false } });
      else if (hadPending) confirm.push({ id: rec.id, data: settle });
      continue;
    }
    if (plan.kind === "none") {
      if (settled.salePrice != null) onSaleAfter = true;
      if (plan.note) notes.push(`${lv.sku} ${plan.note}`);
      if (hadPending) confirm.push({ id: rec.id, data: settle });
      continue;
    }
    if (plan.note) notes.push(`${lv.sku} ${plan.note}`);
    if (plan.record.salePrice != null) onSaleAfter = true;
    updates.push({ id: lv.id, price: plan.price.toFixed(2), compareAtPrice: money(plan.compareAtPrice) });
    ahead.push({
      id: rec.id,
      data: {
        shopifyVariantId: lv.id,
        origPrice: money(plan.record.origPrice),
        origCompareAt: money(plan.record.origCompareAt),
        // The last CONFIRMED price stays until Shopify answers.
        salePrice: money(settled.salePrice),
        pendingPrice: money(plan.price),
        pendingRestore: plan.record.salePrice == null,
      },
    });
    confirm.push({ id: rec.id, data: { salePrice: money(plan.record.salePrice), pendingPrice: null, pendingRestore: false } });
  }
  const write = (rows: { id: string; data: Prisma.EosVariantUpdateInput }[]) =>
    rows.length ? prisma.$transaction(rows.map((r) => prisma.eosVariant.update({ where: { id: r.id }, data: r.data }))) : Promise.resolve([]);
  // Recorded BEFORE the write: if the run dies after Shopify took the price,
  // the next run finds the pending price, sees it live, and knows it is ours.
  await write(ahead);
  const add = onSaleAfter ? saleTagsFor(sale.tagsAdd, it.category).filter((t) => !lp.tags.includes(t)) : [];
  const remove = !onSaleAfter ? it.tagsAdded.filter((t) => lp.tags.includes(t)) : [];
  let res: { priceErrs: string[]; tagErrs: string[] };
  try {
    res = await shopifyWrite(lp, updates, add, remove);
  } catch (err) {
    // Unknown whether the prices landed: the pending record stays; the next run settles it.
    return { pushState: "FAILED", pushNote: (err instanceof Error ? err.message : String(err)).slice(0, 500) };
  }
  if (res.priceErrs.length) {
    // Refused: no price was written. Clear what was in flight; keep the rest settled.
    await write(ahead.map((a) => ({ id: a.id, data: { pendingPrice: null, pendingRestore: false } })));
    await write(confirm.filter((c) => !ahead.some((a) => a.id === c.id)));
    return { pushState: "FAILED", pushNote: res.priceErrs.join("; ").slice(0, 500) };
  }
  await write(confirm);
  const tagsAdded = onSaleAfter ? [...new Set([...it.tagsAdded, ...add])] : [];
  if (res.tagErrs.length) {
    // Prices are in and recorded; only the tags are retried.
    return { pushState: "FAILED", pushNote: `prices set; tags failed: ${res.tagErrs.join("; ")}`.slice(0, 500), tagsAdded: onSaleAfter ? it.tagsAdded : [] };
  }
  if (kept.length) notes.unshift(`repriced by hand, left alone: ${kept.join(", ")}`);
  if (lp.status !== "ACTIVE") notes.push(`not live online (${lp.status.toLowerCase()})`);
  if (pct > 0 && !onSaleAfter && !kept.length) notes.push("no size could be marked down");
  return {
    appliedPercent: pct,
    pushState: kept.length ? "KEPT" : pct > 0 ? (onSaleAfter ? "APPLIED" : "SKIPPED") : "RESTORED",
    pushNote: notes.join("; ").slice(0, 500) || null,
    tagsAdded,
    pushedAt: new Date(),
  };
}

async function syncOnline(sale: EosSale, pending: ItemRow[], target: Map<string, number>, deadline: number): Promise<{ done: boolean; tally: Record<string, number> }> {
  const tally: Record<string, number> = {};
  const doShopify = sale.channels.includes("SHOPIFY");
  for (let i = 0; i < pending.length; i += 20) {
    if (Date.now() > deadline) return { done: false, tally };
    const batch = pending.slice(i, i + 20);
    const ids = doShopify ? batch.map((b) => b.shopifyProductId).filter((x): x is string => !!x) : [];
    const live = new Map((ids.length ? await fetchProducts(ids) : []).map((p) => [p.id, p]));
    await pool(batch, CONCURRENCY, async (it) => {
      const pct = target.get(it.id) ?? 0;
      let data: Prisma.EosItemUpdateInput;
      try {
        data = doShopify
          ? await syncOneOnline(sale, it, pct, live.get(it.shopifyProductId ?? ""))
          : { appliedPercent: pct, pushState: pct > 0 ? "APPLIED" : "RESTORED", pushNote: "stores only (Shopify not a channel of this sale)", pushedAt: new Date() };
      } catch (err) {
        data = { pushState: "FAILED", pushNote: (err instanceof Error ? err.message : String(err)).slice(0, 500) };
      }
      await prisma.eosItem.update({ where: { id: it.id }, data });
      const k = String(data.pushState ?? "?").toLowerCase();
      tally[k] = (tally[k] ?? 0) + 1;
    });
  }
  return { done: true, tally };
}

const fmtTally = (t: Record<string, number>) => Object.entries(t).map(([k, n]) => `${n} ${k}`).join(", ") || "nothing to change";

// ---------------------------------------------------------------------------
// Rounds, sync, end
// ---------------------------------------------------------------------------

/**
 * Move each channel to its latest due round, and the rounds' states with them.
 * True when either channel changed round (a sync is then requested).
 */
export async function promoteRounds(saleId: string, now = new Date()): Promise<boolean> {
  const sale = await prisma.eosSale.findUniqueOrThrow({ where: { id: saleId }, select: { onlineRound: true, storesRound: true } });
  const rounds = await prisma.eosRound.findMany({ where: { saleId }, orderBy: { number: "asc" } });
  const ch = channelRounds(rounds, now);
  const ops = [];
  for (const r of rounds) {
    const state = roundStateFor(r, ch);
    if (state !== r.state) ops.push(prisma.eosRound.update({ where: { id: r.id }, data: { state, ...(state === "LIVE" && !r.startedAt ? { startedAt: now } : {}) } }));
  }
  const moved = ch.online !== sale.onlineRound || ch.stores !== sale.storesRound;
  if (moved) ops.push(prisma.eosSale.update({ where: { id: saleId }, data: { onlineRound: ch.online, storesRound: ch.stores, syncRequested: true } }));
  if (ops.length) await prisma.$transaction(ops);
  return moved;
}

/** Bring the shops in line with the live round. Resumable. */
export async function syncSale(id: string, deadline: number): Promise<string> {
  if (!(await claim(id))) return "busy — another run is working on this sale";
  const sale = await prisma.eosSale.findUniqueOrThrow({ where: { id } });
  try {
    if (sale.state !== "ACTIVE") {
      await release(id);
      return `not synced: sale is ${sale.state.toLowerCase()}`;
    }
    const t = await targets(id);
    if (t.onlineRound == null && t.storesRound == null) {
      await release(id, { syncRequested: false });
      return "no round is live yet";
    }
    // Before its online start a round is not online: every product stays (or
    // goes back to) what the online round says — full price before round 1.
    const pending = pendingItems(t.items, t.online);
    const online = await syncOnline(sale, pending, t.online, deadline);
    // Stores after online, from fresh rows: the online step adds the sizes
    // Shopify sells that Origio does not hold, and the till list needs them too.
    const fresh = await targets(id);
    let sitoo: Prisma.EosSaleUpdateInput = {};
    let storesFailed = false;
    try {
      sitoo = await syncSitoo(sale, fresh.items, fresh.stores);
    } catch (err) {
      storesFailed = true;
      const msg = err instanceof Error ? err.message : String(err);
      sitoo = { sitooResult: err instanceof StoresBlocked ? msg : `Stores FAILED (retried every run): ${msg}` };
    }
    await release(id, {
      ...sitoo,
      // A store failure keeps the request open, so the cron tries the tills again.
      ...(online.done && !storesFailed ? { syncRequested: false } : {}),
      lastResult:
        `Online round ${t.onlineRound ?? "— (not started)"}, stores round ${t.storesRound ?? "— (not started)"}` +
        `${online.done ? "" : " (continues next run)"}. Online: ${fmtTally(online.tally)}.`,
    });
    return online.done ? "synced" : "continuing";
  } catch (err) {
    await release(id, { lastResult: `Sync failed: ${err instanceof Error ? err.message : String(err)}` });
    throw err;
  }
}

async function endSitoo(sale: EosSale): Promise<Prisma.EosSaleUpdateInput> {
  if (!sale.sitooVoucherId && !sale.sitooPricelistId) return {};
  const done: string[] = [];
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

/** Full prices back, everywhere. Resumable. */
export async function endSale(id: string, deadline: number): Promise<string> {
  if (!(await claim(id))) return "busy — another run is working on this sale";
  let sale = await prisma.eosSale.findUniqueOrThrow({ where: { id } });
  try {
    if (!["ACTIVE", "ENDING"].includes(sale.state)) {
      await release(id);
      return `not ended: sale is ${sale.state.toLowerCase()}`;
    }
    if (sale.state !== "ENDING") sale = await prisma.eosSale.update({ where: { id }, data: { state: "ENDING" } });
    let sitoo: Prisma.EosSaleUpdateInput = {};
    try {
      sitoo = await endSitoo(sale);
    } catch (err) {
      sitoo = { sitooResult: `Ending in the stores FAILED: ${err instanceof Error ? err.message : String(err)}` };
    }
    // Everything that was ever marked down online goes back.
    const items = await prisma.eosItem.findMany({
      where: {
        saleId: id,
        OR: [{ variants: { some: { OR: [{ salePrice: { not: null } }, { pendingPrice: { not: null } }] } } }, { tagsAdded: { isEmpty: false } }],
      },
      include: { variants: true, discounts: true },
    });
    const zero = new Map(items.map((it) => [it.id, 0]));
    const online = await syncOnline(sale, items, zero, deadline);
    // A restore that failed keeps the sale ENDING, so the next run tries again:
    // a product stuck at a sale price is worse than a retry every five minutes.
    const failed = online.done
      ? await prisma.eosItem.count({
          where: {
            saleId: id,
            OR: [
              { variants: { some: { OR: [{ salePrice: { not: null } }, { pendingPrice: { not: null } }] } } },
              { pushState: "FAILED", tagsAdded: { isEmpty: false } },
            ],
          },
        })
      : 0;
    const done = online.done && failed === 0;
    if (done) await prisma.eosRound.updateMany({ where: { saleId: id, state: { in: ["LIVE", "SCHEDULED"] } }, data: { state: "DONE" } });
    await release(id, {
      ...sitoo,
      ...(done ? { state: "ENDED", endedAt: new Date(), syncRequested: false } : {}),
      lastResult: done
        ? `Ended. Online: ${fmtTally(online.tally)}.`
        : `Ending (continues next run${failed ? `; ${failed} product(s) failed to restore and are retried` : ""}): ${fmtTally(online.tally)}.`,
    });
    return done ? "ended" : "continuing";
  } catch (err) {
    await release(id, { lastResult: `End failed: ${err instanceof Error ? err.message : String(err)}` });
    throw err;
  }
}

/** The cron: end what is due, start due rounds, sync what asks for it. */
export async function runDueEos(budgetMs = 250_000): Promise<{ id: string; name: string; action: string; result: string }[]> {
  const deadline = Date.now() + budgetMs;
  const now = new Date();
  const out: { id: string; name: string; action: string; result: string }[] = [];
  const run = async (s: { id: string; name: string }, action: string, fn: () => Promise<string>) => {
    try {
      out.push({ id: s.id, name: s.name, action, result: await fn() });
    } catch (err) {
      out.push({ id: s.id, name: s.name, action, result: `failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  };
  const toEnd = await prisma.eosSale.findMany({ where: { OR: [{ state: "ENDING" }, { state: "ACTIVE", endsAt: { lte: now } }] } });
  for (const s of toEnd) {
    if (Date.now() > deadline) break;
    await run(s, "end", () => endSale(s.id, deadline));
  }
  const active = await prisma.eosSale.findMany({ where: { state: "ACTIVE", OR: [{ endsAt: null }, { endsAt: { gt: now } }] } });
  for (const s of active) {
    if (Date.now() > deadline) break;
    if (await promoteRounds(s.id, now)) out.push({ id: s.id, name: s.name, action: "round", result: "next round live" });
  }
  // A flash sale that ended since the last run frees its products: products
  // held back for it (online and in the stores) join the sale now.
  const flashEnded = await prisma.flashSale.count({ where: { state: "ENDED", endedAt: { gte: new Date(now.getTime() - 15 * 60_000) } } });
  if (flashEnded) await prisma.eosSale.updateMany({ where: { state: "ACTIVE", rounds: { some: { state: "LIVE" } } }, data: { syncRequested: true } });
  const toSync = await prisma.eosSale.findMany({ where: { state: "ACTIVE", syncRequested: true } });
  for (const s of toSync) {
    if (Date.now() > deadline) break;
    await run(s, "sync", () => syncSale(s.id, deadline));
  }
  return out;
}

/** SKUs an end-of-season sale has marked down online — pushes leave their price alone. */
export async function skusInLiveEos(skus: string[]): Promise<Set<string>> {
  if (!skus.length) return new Set();
  const rows = await prisma.eosVariant.findMany({
    where: {
      sku: { in: skus, mode: "insensitive" },
      OR: [{ salePrice: { not: null } }, { pendingPrice: { not: null } }],
      item: { sale: { state: { in: ["ACTIVE", "ENDING"] } } },
    },
    select: { sku: true },
  });
  return new Set(rows.map((r) => r.sku.toUpperCase()));
}

// ---------------------------------------------------------------------------
// Tags ahead of prices
// ---------------------------------------------------------------------------
//
// The sale's online tags (e.g. SALE_FW26) can go on before any price moves, so
// the webshop can be merchandised in good time. Only tags a product LACKED are
// recorded in `tagsAdded`, so the end of the sale never strips a tag a product
// already had. A tag failure is reported, never recorded as a price failure
// (pushState FAILED would pull the product into the next price sync at 0%,
// which removes its tags again). Prices are not touched.

/**
 * The shop's own sale collections by product type, on top of the sale's tags:
 * shoes, sneakers, boots and sandals get SALE_FOOTWEAR; accessories, home,
 * apothecary and care get SALE_AC (the categories already carrying them online).
 */
export const FOOTWEAR_TAG = "SALE_FOOTWEAR";
export const ACCESSORY_TAG = "SALE_AC";
export function categoryTag(category: string | null): string | null {
  const c = (category ?? "").trim();
  if (/shoe|sneaker|boot|sandal/i.test(c)) return FOOTWEAR_TAG;
  if (/^(sock|sunglass|cap\b|hat\b|beanie|scarf|glove|belt|bag|wallet|jewel|home|apothecary|care\b|clothing care|book)/i.test(c)) return ACCESSORY_TAG;
  return null;
}
/** Every tag a discounted product carries online: the sale's own, plus its category tag. */
export function saleTagsFor(saleTags: string[], category: string | null): string[] {
  const extra = saleTags.length ? categoryTag(category) : null;
  return extra && !saleTags.includes(extra) ? [...saleTags, extra] : saleTags;
}

type TagItem = Pick<ItemRow, "id" | "excluded" | "fullPrice" | "shopifyProductId" | "appliedPercent" | "tagsAdded"> & {
  discounts: { roundId: string; percentOff: number }[];
};

/**
 * Who should carry the tags: on the sale, on Shopify, discounted in the live
 * online round or the next one (round 1 before the sale starts). `remove` = we
 * tagged it, it no longer qualifies, and no sale price of ours is live on it.
 */
export function planTags<T extends TagItem>(
  items: T[],
  rounds: { id: string; number: number }[],
  onlineRound: number | null,
  mode: "sync" | "remove" = "sync"
): { add: T[]; remove: T[]; upcoming: number | null } {
  const nums = rounds.map((r) => r.number).sort((a, b) => a - b);
  const upcoming = onlineRound == null ? nums[0] ?? null : nums.find((n) => n > onlineRound) ?? null;
  const want = (it: T) => {
    if (mode === "remove" || it.excluded || !it.shopifyProductId || it.fullPrice == null) return false;
    const by = new Map(it.discounts.map((d) => [d.roundId, d.percentOff]));
    const at = (n: number | null) => (n == null ? 0 : effectivePercent(rounds, by, n) ?? 0);
    return at(onlineRound) > 0 || at(upcoming) > 0;
  };
  const add: T[] = [];
  const remove: T[] = [];
  for (const it of items) {
    if (want(it)) add.push(it);
    else if (it.tagsAdded.length && (it.appliedPercent ?? 0) === 0) remove.push(it);
  }
  return { add, remove, upcoming };
}

export interface TagRun {
  dryRun: boolean;
  tags: string[];
  /** Products that should carry the tags / lose them (dry run: what would be touched). */
  toTag: number;
  /** Of toTag: how many also get SALE_FOOTWEAR / SALE_AC. */
  footwear: number;
  accessories: number;
  toUntag: number;
  added: number;
  removed: number;
  already: number;
  errors: string[];
  done: boolean;
  upcoming: number | null;
}

/** Put the sale's tags on (or take them off) online, prices untouched. Resumable. */
export async function pushTags(saleId: string, opts: { mode?: "sync" | "remove"; dryRun?: boolean; deadline: number }): Promise<TagRun> {
  const mode = opts.mode ?? "sync";
  const sale = await prisma.eosSale.findUniqueOrThrow({ where: { id: saleId } });
  const rounds = await prisma.eosRound.findMany({ where: { saleId }, select: { id: true, number: true } });
  const items = await prisma.eosItem.findMany({
    where: { saleId },
    select: { id: true, category: true, excluded: true, fullPrice: true, shopifyProductId: true, appliedPercent: true, tagsAdded: true, discounts: { select: { roundId: true, percentOff: true } } },
  });
  const plan = planTags(items, rounds, sale.onlineRound, mode);
  const tags = sale.tagsAdd;
  const cat = (t: string) => plan.add.filter((it) => categoryTag(it.category) === t).length;
  const out: TagRun = { dryRun: !!opts.dryRun, tags, toTag: plan.add.length, footwear: cat(FOOTWEAR_TAG), accessories: cat(ACCESSORY_TAG), toUntag: plan.remove.length, added: 0, removed: 0, already: 0, errors: [], done: true, upcoming: plan.upcoming };
  if (!sale.channels.includes("SHOPIFY")) throw new Error("Online (Shopify) is not a channel of this sale");
  if (mode === "sync" && !tags.length) throw new Error("Set the online tags first (Sale → Online tags while discounted)");
  if (opts.dryRun) return out;
  if (!(await claim(saleId))) throw new Error("Another run is working on this sale — try again in a minute");
  try {
    const work = [...plan.add.map((it) => ({ it, on: true })), ...plan.remove.map((it) => ({ it, on: false }))];
    for (let i = 0; i < work.length; i += 20) {
      if (Date.now() > opts.deadline) {
        out.done = false;
        break;
      }
      const batch = work.slice(i, i + 20);
      const live = new Map((await fetchProducts(batch.map((b) => b.it.shopifyProductId!).filter(Boolean))).map((p) => [p.id, p]));
      await pool(batch, CONCURRENCY, async ({ it, on }) => {
        const lp = live.get(it.shopifyProductId ?? "");
        if (!lp) {
          // Gone from Shopify: nothing of ours can be on it.
          if (!on && it.tagsAdded.length) await prisma.eosItem.update({ where: { id: it.id }, data: { tagsAdded: [] } });
          else if (on) out.errors.push(`${it.id}: not found on Shopify`);
          return;
        }
        // Only what it lacks is added — and only that is ours to take off later.
        const add = on ? saleTagsFor(tags, it.category).filter((t) => !lp.tags.includes(t)) : [];
        const remove = on ? [] : it.tagsAdded.filter((t) => lp.tags.includes(t));
        if (!add.length && !remove.length) {
          if (on) out.already++;
          if (!on && it.tagsAdded.length) await prisma.eosItem.update({ where: { id: it.id }, data: { tagsAdded: [] } });
          return;
        }
        const r = await shopifyWrite(lp, [], add, remove).catch((err) => ({ priceErrs: [], tagErrs: [err instanceof Error ? err.message : String(err)] }));
        if (r.tagErrs.length) {
          out.errors.push(`${lp.title}: ${r.tagErrs.join("; ")}`);
          return;
        }
        await prisma.eosItem.update({ where: { id: it.id }, data: { tagsAdded: on ? [...new Set([...it.tagsAdded, ...add])] : [] } });
        if (on) out.added++;
        else out.removed++;
      });
    }
  } finally {
    await release(saleId, {
      lastResult:
        `Tags ${tags.join(", ")} (+ ${FOOTWEAR_TAG}/${ACCESSORY_TAG} by category): ${out.added} tagged, ${out.already} already had them, ${out.removed} untagged` +
        `${out.done ? "" : " (press again to continue)"}${out.errors.length ? `; ${out.errors.length} failed: ${out.errors.slice(0, 3).join(" | ")}` : ""}. Prices unchanged.`,
    });
  }
  return out;
}
