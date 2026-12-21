// Pure helpers shared by the server and the set-list page.

export interface RoundRef {
  id: string;
  number: number;
}

/**
 * The discount a product has in a round: the latest one set at or before it
 * (carry forward). Null = never set = full price.
 */
export function effectivePercent(
  rounds: RoundRef[],
  byRound: Record<string, number> | Map<string, number>,
  roundNumber: number
): number | null {
  const get = (id: string) => (byRound instanceof Map ? byRound.get(id) : byRound[id]);
  let out: number | null = null;
  for (const r of [...rounds].sort((a, b) => a.number - b.number)) {
    if (r.number > roundNumber) break;
    const v = get(r.id);
    if (v != null) out = v;
  }
  return out;
}

/** Sale price: percent off, to the nearest `rounding` kroner. */
export function eosSalePrice(base: number, percentOff: number, rounding: number): number {
  if (!(percentOff > 0)) return base;
  const step = rounding > 0 ? rounding : 1;
  return Math.round((base * (1 - percentOff / 100)) / step) * step;
}

// ---------------------------------------------------------------------------
// One size, online: what to write, and what to record before writing.
// ---------------------------------------------------------------------------

/** What the sale holds for one size. salePrice != null = this sale's price is (meant to be) live. */
export interface VariantRecord {
  origPrice: number | null;
  origCompareAt: number | null;
  salePrice: number | null;
}

export type VariantPlan =
  /** Nothing to write. `note` says why when it matters (already cheaper than this round). */
  | { kind: "none"; note?: string }
  /** Somebody repriced it during the sale: leave it. `release` = forget it (back to full anyway). */
  | { kind: "kept"; release: boolean }
  /** Write price/compareAt — after recording `record`, so a crash mid-write never loses the original. */
  | { kind: "set"; price: number; compareAtPrice: number | null; record: VariantRecord; note?: string };

export function planVariant(
  rec: VariantRecord,
  live: { price: number; compareAtPrice: number | null },
  pct: number,
  full: number | null,
  rounding: number
): VariantPlan {
  let ours = rec.salePrice != null;
  if (ours && live.price !== rec.salePrice) {
    // Still exactly what we recorded as the original: our write never landed
    // (a crash between recording and writing). Not a hand reprice — start over.
    const untouched = rec.origPrice != null && live.price === rec.origPrice && (live.compareAtPrice ?? null) === (rec.origCompareAt ?? null);
    if (!untouched) return { kind: "kept", release: pct === 0 };
    ours = false;
  }
  const origPrice = ours ? rec.origPrice! : live.price;
  const origCompareAt = ours ? rec.origCompareAt : live.compareAtPrice;
  const liveFull = Math.max(origPrice, origCompareAt ?? 0);
  const base = full ?? liveFull;
  const restore = (): VariantPlan =>
    ours ? { kind: "set", price: origPrice, compareAtPrice: origCompareAt, record: { origPrice, origCompareAt, salePrice: null } } : { kind: "none" };
  if (!(pct > 0)) return restore();
  const p = eosSalePrice(base, pct, rounding);
  if (!(p > 0 && p < base)) return restore();
  if (ours && rec.salePrice === p && live.compareAtPrice === base) return { kind: "none" };
  // Already cheaper than this round would make it (an earlier, deeper
  // markdown): a sale never raises a price. A deeper round still applies.
  if (!ours && p >= live.price) return { kind: "none", note: `already at ${live.price}, below ${pct}% off ${base} (${p})` };
  let note: string | undefined;
  if (!ours && full != null && liveFull !== full) note = `online full price ${liveFull} ≠ reference ${full}`;
  return { kind: "set", price: p, compareAtPrice: base, record: { origPrice, origCompareAt, salePrice: p }, note };
}

/** A size's record including a write that may still be in flight. */
export interface VariantRecordWithPending extends VariantRecord {
  pendingPrice: number | null;
  pendingRestore: boolean;
}

/**
 * Settle an in-flight write against what Shopify shows now: if the live price is
 * the pending one, it landed (salePrice becomes it, or null for a restore);
 * otherwise it did not, and the last confirmed salePrice stands.
 */
export function resolvePending(rec: VariantRecordWithPending, livePrice: number): VariantRecord {
  if (rec.pendingPrice == null) return { origPrice: rec.origPrice, origCompareAt: rec.origCompareAt, salePrice: rec.salePrice };
  const landed = livePrice === rec.pendingPrice;
  return {
    origPrice: rec.origPrice,
    origCompareAt: rec.origCompareAt,
    salePrice: landed ? (rec.pendingRestore ? null : rec.pendingPrice) : rec.salePrice,
  };
}

// ---------------------------------------------------------------------------
// Sell-through and weeks to sell out
// ---------------------------------------------------------------------------

/** The default sales window. */
export const DEFAULT_SALES_DAYS = 90;
export const SALES_WINDOWS = [7, 14, 30, 60, 90] as const;

/** Share of what there was that sold over the window: sold / (sold + on hand). Null when nothing either way. */
export function sellThrough(sold: number, onHand: number): number | null {
  const base = sold + onHand;
  return base > 0 ? sold / base : null;
}

/**
 * Units a week at `pct` off, from the window's rate at `currentPct` off.
 * Sales scale by ((1 − pct) / (1 − current))^−elasticity: with elasticity 2,
 * 25% off a full-price product sells ~1.78×, 50% off ~4×.
 */
export function weeklyRateAt(sold: number, currentPct: number, pct: number, elasticity: number, windowDays = 28): number {
  const base = Math.max(sold, 0) / (Math.max(windowDays, 1) / 7);
  if (!(base > 0)) return 0;
  const from = 1 - Math.min(Math.max(currentPct, 0), 95) / 100;
  const to = 1 - Math.min(Math.max(pct, 0), 95) / 100;
  return base * Math.pow(to / from, -elasticity);
}

/** Weeks to sell what is on hand at that rate. Infinity with no sales; 0 with no stock. */
export function weeksToSellOut(onHand: number, weeklyRate: number): number {
  if (onHand <= 0) return 0;
  return weeklyRate > 0 ? onHand / weeklyRate : Infinity;
}

// ---------------------------------------------------------------------------
// Which round each channel is in
// ---------------------------------------------------------------------------

export interface RoundTiming {
  number: number;
  state: "DRAFT" | "SCHEDULED" | "LIVE" | "DONE";
  startsAt: Date | null;
  /** Null = the stores start with online. */
  storesStartsAt: Date | null;
}

/**
 * The round each channel is in now: the latest scheduled (or started) round
 * whose start in that channel has passed. Online and the stores can be in
 * different rounds — round 1 often launches online a day before the tills.
 */
export function channelRounds(rounds: RoundTiming[], now: Date): { online: number | null; stores: number | null } {
  let online: number | null = null;
  let stores: number | null = null;
  for (const r of [...rounds].sort((a, b) => a.number - b.number)) {
    if (r.state === "DRAFT") continue;
    const storesAt = r.storesStartsAt ?? r.startsAt;
    if (r.startsAt && r.startsAt <= now) online = r.number;
    if (storesAt && storesAt <= now) stores = r.number;
  }
  return { online, stores };
}

/** A round's state from where the channels are: live in either, done once both have moved past it. */
export function roundStateFor(r: RoundTiming, ch: { online: number | null; stores: number | null }): RoundTiming["state"] {
  if (r.state === "DRAFT") return "DRAFT";
  if (r.number === ch.online || r.number === ch.stores) return "LIVE";
  const passed = (c: number | null) => c != null && c > r.number;
  if (passed(ch.online) && passed(ch.stores)) return "DONE";
  return r.state === "DONE" ? "DONE" : "SCHEDULED";
}
