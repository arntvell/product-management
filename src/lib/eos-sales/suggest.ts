// Suggested discounts for the next round, from how each product sold at the
// discount it has now. Advice only: written to EosSuggestion, shown in the
// set-list's "Suggested" column, and nothing reaches a shop until a person
// uses a suggestion.
//
// THE MODEL (per product, each on its own: no pyramid after round 1)
//   1. Demand. What it sold since the live round started, per channel since that
//      channel's start, turned into a full-price weekly rate with the lift curve
//      (units at d% ≈ full-price units × LIFT[d]). Blended with a prior: the
//      rate the model assumed last time (`baseWeekly`), scaled by how the whole
//      sale did against expectations (Christmas weeks are not normal weeks), or,
//      for a product with none, its style's / category's rate on the sale.
//   2. Plan. Every non-decreasing path of 5-step discounts over the rounds left,
//      each round at most its `suggestMax`, never below what the product carries
//      now. Units per round = min(stock left, rate × LIFT[d] × weeks). Value =
//      revenue ex VAT + what is left at the end at salvage (25% of cost, core
//      products 75%: they carry into next season). The best path's first step is
//      the suggestion; a tie goes to the shallower discount.
// Measured: LIFT from Livid's own sales in the winter 2025/26 and summer 2026
// sales (no-sale weeks carried). 65 and 70 are extrapolated (flattening).
import { prisma } from "@/lib/db";
import { unitsSold } from "@/lib/flash-sales/sales";
import { loomStockAll } from "@/lib/loom/stock";
import { effectivePercent } from "./discounts";

export const LIFT: Record<number, number> = {
  0: 1.0, 5: 1.1, 10: 1.3, 15: 1.9, 20: 1.95, 25: 2.15, 30: 2.45, 35: 3.0, 40: 3.6, 45: 3.9, 50: 4.1, 55: 4.3, 60: 4.5, 65: 4.65, 70: 4.8,
};
export const lift = (pct: number) => LIFT[Math.max(...Object.keys(LIFT).map(Number).filter((l) => l <= pct + 2.4))] ?? 1;

/** Weeks of prior the observed rate is blended with: after two weeks, the data weighs as much as the prior. */
const PRIOR_WEEKS = 2;
/** Chosen 2026-12-22: each product may give up 5% of its best profit to sell more (pure profit never goes past ~40%). */
export const DEFAULT_CLEARANCE = 0.05;
const SALVAGE = 0.25;
const SALVAGE_CORE = 0.75;
const VAT = 1.25;

export interface PlanInput {
  /** Full-price units per week. */
  rate: number;
  stock: number;
  /** Full price incl VAT. */
  full: number;
  cost: number;
  core: boolean;
  /** What it carries now (the path never goes below). */
  current: number;
  /** Per round left: weeks it runs and its cap. */
  rounds: { weeks: number; max: number }[];
}

export interface Plan {
  path: number[];
  value: number;
  sold: number;
  left: number;
}

/**
 * The best non-decreasing path of discounts over the rounds left. A sale
 * discount starts at 15%: from full price the next step is 15, not 5.
 *
 * `clearance` (0–0.5) trades profit for clearing: of the paths worth at least
 * (1 − clearance) × the best one, the one that sells the most wins (a tie goes
 * to the shallower). 0 = pure profit. A product that clears anyway is unaffected.
 */
export function bestPath(x: PlanInput, clearance = 0): Plan {
  const net = x.full / VAT;
  const salvage = x.cost * (x.core ? SALVAGE_CORE : SALVAGE);
  const all: Plan[] = [];
  const walk = (i: number, floor: number, path: number[], left: number, value: number) => {
    if (i === x.rounds.length) {
      all.push({ path: [...path], value: value + left * salvage, sold: x.stock - left, left });
      return;
    }
    const r = x.rounds[i];
    const cap = Math.max(r.max, floor);
    for (let d = floor; d <= cap; d = d === 0 ? 15 : d + 5) {
      const q = Math.min(left, x.rate * lift(d) * r.weeks);
      path.push(d);
      walk(i + 1, d, path, left - q, value + q * net * (1 - d / 100));
      path.pop();
    }
  };
  const c = Math.max(0, x.current);
  walk(0, c === 0 ? 0 : Math.max(15, Math.ceil(c / 5) * 5), [], x.stock, 0);
  // Paths are generated shallow-first, so "strictly better" keeps the shallower on a tie.
  let best = all[0];
  for (const p of all) if (p.value > best.value + 1e-6) best = p;
  if (!(clearance > 0)) return best;
  const floor = best.value * (1 - Math.min(clearance, 0.5));
  let pick = best;
  for (const p of all) if (p.value >= floor - 1e-6 && p.sold > pick.sold + 1e-6) pick = p;
  return pick;
}

/** Full-price weekly rate from what sold at `pct` over `weeks`. */
export const observedRate = (units: number, weeks: number, pct: number) => (weeks > 0 ? Math.max(units, 0) / weeks / lift(pct) : 0);

/** Observed rate blended with a prior, weighted by weeks of data. */
export const blend = (obs: number, weeks: number, prior: number) => Math.max((obs * weeks + prior * PRIOR_WEEKS) / (weeks + PRIOR_WEEKS), 0.02);

// ---------------------------------------------------------------------------
// Loading and writing
// ---------------------------------------------------------------------------

const DAY = 86_400_000;
const median = (xs: number[]) => {
  const s = xs.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

export interface SuggestRun {
  round: number;
  written: boolean;
  counts: Record<string, number>;
  /** Actual ÷ expected sales across products with a prior (1 = as the model expected). */
  calibration: number | null;
  daysObserved: number;
  note: string;
  sample: { sku: string; p: number | null; why: string }[];
  /** Over every product's plan: units sold by the end, units left, and value (revenue ex VAT + leftovers at salvage). */
  plan: { sold: number; left: number; value: number };
}

/** Suggest the given round from the sales of the round before it. Writes unless dryRun. */
export async function suggestRound(saleId: string, roundId: string, opts: { dryRun?: boolean; now?: Date; clearance?: number } = {}): Promise<SuggestRun> {
  const clearance = Math.min(Math.max(opts.clearance ?? DEFAULT_CLEARANCE, 0), 0.5);
  const now = opts.now ?? new Date();
  const sale = await prisma.eosSale.findUniqueOrThrow({ where: { id: saleId }, include: { rounds: { orderBy: { number: "asc" } } } });
  const target = sale.rounds.find((r) => r.id === roundId);
  if (!target) throw new Error("Round not found");
  if (!sale.endsAt) throw new Error("Set when the sale ends first");
  if (target.state === "LIVE" || target.state === "DONE") throw new Error("This round has already started");
  const prev = sale.rounds.filter((r) => r.number < target.number).at(-1);
  if (!prev?.startsAt || prev.startsAt > now) throw new Error(`Nothing to learn from yet: ${prev ? `round ${prev.number}` : "no earlier round"} has not started online`);

  const onlineStart = prev.startsAt;
  const storesStart = prev.storesStartsAt ?? prev.startsAt;
  const wOn = Math.max(0, (now.getTime() - onlineStart.getTime()) / DAY / 7);
  const wSt = storesStart <= now ? Math.max(0, (now.getTime() - storesStart.getTime()) / DAY / 7) : 0;
  const daysOn = Math.ceil(wOn * 7);
  const daysSt = Math.ceil(wSt * 7);

  // Rounds left: target … last, each running to the next one's start (or the end).
  const left = sale.rounds.filter((r) => r.number >= target.number);
  let lastCap = 40;
  const plan = left.map((r, i) => {
    const from = r.startsAt ?? now;
    const to = left[i + 1]?.startsAt ?? sale.endsAt!;
    lastCap = r.suggestMax ?? lastCap;
    return { weeks: Math.max(0, (to.getTime() - from.getTime()) / DAY / 7), max: lastCap };
  });

  const items = await prisma.eosItem.findMany({
    where: { saleId, excluded: false },
    include: {
      discounts: { select: { roundId: true, percentOff: true } },
      variants: { select: { sku: true } },
      // Only earlier rounds' estimates: pressing twice must not feed this round's output back in.
      suggestions: { where: { baseWeekly: { not: null }, round: { number: { lt: target.number } } }, select: { baseWeekly: true, round: { select: { number: true } } } },
    },
  });
  const colorways = await prisma.colorway.findMany({
    where: { id: { in: items.map((i) => i.colorwayId) } },
    select: { id: true, styleId: true, isCore: true, variants: { select: { variantSku: true, averageCostNok: true } } },
  });
  const cw = new Map(colorways.map((c) => [c.id, c]));
  const [soldOn, soldSt, stock] = await Promise.all([unitsSold(Math.max(daysOn, 1)), daysSt ? unitsSold(daysSt) : Promise.resolve(null), loomStockAll()]);

  type Row = {
    it: (typeof items)[number];
    current: number;
    uOn: number;
    uSt: number;
    obs: number;
    weeks: number;
    prior: number | null;
    stock: number;
    stores: number;
    full: number;
    cost: number | null;
    core: boolean;
    style: string | null;
  };
  const rows: Row[] = [];
  for (const it of items) {
    if (it.fullPrice == null) continue;
    const by = new Map(it.discounts.map((d) => [d.roundId, d.percentOff]));
    const current = effectivePercent(sale.rounds, by, prev.number) ?? 0;
    const skus = new Set([...it.variants.map((v) => v.sku.toUpperCase()), ...(cw.get(it.colorwayId)?.variants.map((v) => v.variantSku.toUpperCase()) ?? [])]);
    let uOn = 0, uSt = 0;
    for (const s of skus) {
      uOn += soldOn.online.get(s) ?? 0;
      uSt += soldSt?.stores.get(s) ?? 0;
    }
    // Per channel, over the time that channel had this price.
    const obs = observedRate(uOn, wOn, current) + observedRate(uSt, wSt, current);
    const st = stock.get(it.colorwayId) ?? stock.get(it.colorwaySku.toUpperCase());
    const c = cw.get(it.colorwayId);
    // A cost at or above the price ex VAT is a data error in Loom (Boot Care Cloths: 8× its price): estimated instead.
    const costs = (c?.variants ?? []).map((v) => Number(v.averageCostNok)).filter((n) => n > 0 && n < Number(it.fullPrice) / VAT);
    const latest = [...it.suggestions].sort((a, b) => b.round.number - a.round.number)[0];
    rows.push({
      it,
      current,
      uOn,
      uSt,
      obs,
      weeks: Math.max(wOn, wSt),
      prior: latest?.baseWeekly ?? null,
      stock: st ? st.total : it.storeStock + it.warehouseStock,
      stores: st ? st.stores : it.storeStock,
      full: Number(it.fullPrice),
      cost: costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null,
      core: !!c?.isCore,
      style: c?.styleId ?? null,
    });
  }

  // How the sale did against what the model expected, for products it had a
  // view on: observed full-price rates over the rates it assumed.
  let expected = 0, actual = 0;
  for (const r of rows) {
    if (r.prior == null) continue;
    expected += r.prior;
    actual += r.obs;
  }
  const calibration = expected > 0 ? Math.min(3, Math.max(0.3, actual / expected)) : null;

  // Priors for products with none: their style's, else their category's, else the sale's median observed rate.
  const pool = (key: (r: Row) => string | null) => {
    const m = new Map<string, number[]>();
    for (const r of rows) {
      const k = key(r);
      if (k) m.set(k, [...(m.get(k) ?? []), r.obs]);
    }
    return new Map([...m].map(([k, v]) => [k, v.reduce((a, b) => a + b, 0) / v.length]));
  };
  const byStyle = pool((r) => r.style);
  const byCat = pool((r) => (r.it.category ? `${r.it.brand}|${r.it.category}` : null));
  const overall = median(rows.map((r) => r.obs)) ?? 0.1;
  // Cost where Loom has none: the brand's median cost ratio, else 22% (Livid) / 45% of the price ex VAT.
  const ratios = new Map<string, number[]>();
  for (const r of rows) if (r.cost) ratios.set(r.it.brand, [...(ratios.get(r.it.brand) ?? []), r.cost / (r.full / VAT)]);
  const ratioFor = (brand: string) => median(ratios.get(brand) ?? []) ?? (/^livid$/i.test(brand) ? 0.22 : 0.45);

  const out: { itemId: string; sku: string; p: number | null; why: string; base: number | null }[] = [];
  const total = { sold: 0, left: 0, value: 0 };
  for (const r of rows) {
    const name = r.it.title;
    if (!r.it.shopifyProductId && r.stores === 0) {
      out.push({ itemId: r.it.id, sku: r.it.colorwaySku, p: null, base: null, why: `${name}: only in the warehouse and not online — nowhere to sell it until it is sent to a store (see Warehouse → stores)` });
      continue;
    }
    if (r.stock <= 0) {
      out.push({ itemId: r.it.id, sku: r.it.colorwaySku, p: null, base: null, why: `${name}: sold out — nothing to price` });
      continue;
    }
    const priorSrc = r.prior != null ? "last estimate" : byStyle.has(r.style ?? "") ? "its style on the sale" : byCat.has(`${r.it.brand}|${r.it.category}`) ? "its category on the sale" : "the sale's median";
    const prior = r.prior != null ? r.prior * (calibration ?? 1) : byStyle.get(r.style ?? "") ?? byCat.get(`${r.it.brand}|${r.it.category}`) ?? overall;
    const rate = blend(r.obs, r.weeks, prior);
    const costEst = r.cost == null;
    const cost = r.cost ?? ratioFor(r.it.brand) * (r.full / VAT);
    const best = bestPath({ rate, stock: r.stock, full: r.full, cost, core: r.core, current: r.current, rounds: plan }, clearance);
    const p = best.path[0];
    total.sold += best.sold;
    total.left += best.left;
    total.value += best.value;
    const atP = rate * lift(p);
    const margin = Math.round((1 - cost / ((r.full / VAT) * (1 - p / 100))) * 100);
    const sold = r.uOn + r.uSt;
    const why =
      `${name}: sold ${sold} in ${Math.max(daysOn, daysSt)} days at ${r.current}%` +
      `${r.prior != null ? ` (expected ~${Math.round(r.prior * lift(r.current) * r.weeks)})` : ""}` +
      ` · full-price rate ${rate.toFixed(1)}/wk (blended with ${priorSrc})` +
      ` · ${r.stock} in stock · at ${p}%: ~${atP.toFixed(1)}/wk` +
      ` · plan ${best.path.join("→")}% sells ~${Math.round(best.sold)} by the end, ${Math.round(best.left)} left` +
      ` · margin at ${p}%: ${margin}%${costEst ? " (cost estimated)" : ""}${p === r.current ? " · hold: deeper would not pay" : ""}`;
    out.push({ itemId: r.it.id, sku: r.it.colorwaySku, p, why, base: rate });
  }

  const counts: Record<string, number> = {};
  for (const o of out) {
    const k = o.p == null ? "none" : o.p === (rows.find((r) => r.it.id === o.itemId)?.current ?? -1) ? `${o.p} (hold)` : String(o.p);
    counts[k] = (counts[k] ?? 0) + 1;
  }
  const note =
    `From sales since round ${prev.number} started (${daysOn} days online, ${daysSt} in the stores)` +
    `${calibration != null ? `; the sale sold ${Math.round(calibration * 100)}% of what the model expected` : ""}.` +
    ` Each product on its own: best plan over the rounds left (caps ${plan.map((x) => x.max).join("/")}%), never below what it carries, revenue ex VAT + leftovers at salvage` +
    `${clearance ? `, giving up at most ${Math.round(clearance * 100)}% of a product's best profit to sell more` : ""}.`;
  if (!opts.dryRun) {
    await prisma.$transaction([
      prisma.eosSuggestion.deleteMany({ where: { roundId } }),
      prisma.eosSuggestion.createMany({ data: out.map((o) => ({ itemId: o.itemId, roundId, percentOff: o.p, reason: o.why.slice(0, 500), baseWeekly: o.base })) }),
      prisma.eosRound.update({ where: { id: roundId }, data: { suggestedAt: now, suggestNote: note } }),
    ]);
  }
  return { round: target.number, written: !opts.dryRun, counts, calibration, daysObserved: Math.max(daysOn, daysSt), note, sample: out.slice(0, 5).map(({ sku, p, why }) => ({ sku, p, why })), plan: { sold: Math.round(total.sold), left: Math.round(total.left), value: Math.round(total.value) } };
}
