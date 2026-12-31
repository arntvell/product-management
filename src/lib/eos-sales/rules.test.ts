// Run: ORIGO_POSTGRES_PRISMA_URL=postgresql://nobody@127.0.0.1:1/none npx tsx --test src/lib/eos-sales/rules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { effectivePercent, eosSalePrice } from "./discounts";
import { isSaleTag, isVintageBrand } from "./eligible";

const rounds = [{ id: "r1", number: 1 }, { id: "r2", number: 2 }, { id: "r3", number: 3 }];

test("a discount carries forward until a later round changes it", () => {
  const d = { r1: 30 };
  assert.equal(effectivePercent(rounds, d, 1), 30);
  assert.equal(effectivePercent(rounds, d, 3), 30);
  assert.equal(effectivePercent(rounds, { r1: 30, r3: 50 }, 2), 30);
  assert.equal(effectivePercent(rounds, { r1: 30, r3: 50 }, 3), 50);
});

test("0 takes a product back to full price from that round; never set is null", () => {
  assert.equal(effectivePercent(rounds, { r1: 30, r2: 0 }, 3), 0);
  assert.equal(effectivePercent(rounds, {}, 3), null);
  assert.equal(effectivePercent(rounds, { r2: 40 }, 1), null);
});

test("sale price is off the full price, rounded to the step", () => {
  assert.equal(eosSalePrice(1299, 30, 10), 910);
  assert.equal(eosSalePrice(2300, 50, 10), 1150);
  assert.equal(eosSalePrice(999, 0, 10), 999);
  assert.equal(eosSalePrice(1049, 25, 1), 787);
});

test("sale tags: every SALE spelling, not presale", () => {
  for (const t of ["SALE", "Sale", "SALE_SS26", "SALE_FW25", "FW22SALE_F", "SALESS23_M", "SALE_FOOTWEAR"]) assert.ok(isSaleTag(t), t);
  for (const t of ["presale-ss26", "PRESALE", "Allseasons", "CORE"]) assert.ok(!isSaleTag(t), t);
});

test("both vintage brands are excluded", () => {
  assert.ok(isVintageBrand("Vintage"));
  assert.ok(isVintageBrand("VINTAGE PACK"));
  assert.ok(!isVintageBrand("Livid"));
});

test("display season: entries first, then season tags, then sale-tag seasons", async () => {
  const { displaySeason } = await import("./eligible");
  assert.equal(displaySeason(["CONTINUITY", "FW26"], ["SS25"]), "FW26");
  assert.equal(displaySeason(["CONTINUITY"], ["SALE", "SALE_SS26", "SS26"]), "SS26");
  assert.equal(displaySeason(["CONTINUITY"], ["FW25", "SALE_FW25"]), "FW25");
  assert.equal(displaySeason(["CONTINUITY"], ["Allseasons_M", "SALE_FW24", "SALE_SS26"]), "SS26");
  assert.equal(displaySeason(["CONTINUITY"], ["FW22SALE_F"]), "FW22");
  assert.equal(displaySeason(["CONTINUITY"], []), null);
});

// ---- one size, online ------------------------------------------------------
import { planVariant } from "./discounts";
const fresh = { origPrice: null, origCompareAt: null, salePrice: null };

test("first touch: records Shopify's price, writes the sale price off the full price", () => {
  const p = planVariant(fresh, { price: 1300, compareAtPrice: null }, 30, 1300, 10);
  assert.deepEqual(p, { kind: "set", price: 910, compareAtPrice: 1300, record: { origPrice: 1300, origCompareAt: null, salePrice: 910 }, note: undefined });
});

test("first touch on an already-reduced product: base is the full price, original kept; never raised", () => {
  const p = planVariant(fresh, { price: 900, compareAtPrice: 1300 }, 50, 1300, 10);
  assert.equal(p.kind, "set");
  if (p.kind === "set") {
    assert.equal(p.price, 650);
    assert.equal(p.compareAtPrice, 1300);
    assert.deepEqual(p.record, { origPrice: 900, origCompareAt: 1300, salePrice: 650 });
  }
  // A shallower round never raises it: left at its lower price, with a note.
  const up = planVariant(fresh, { price: 650, compareAtPrice: 1300 }, 30, 1300, 10);
  assert.ok(up.kind === "none" && /already at 650/.test(up.note ?? ""));
});

test("round change: reprices in place from the recorded original, never back to full in between", () => {
  const rec = { origPrice: 1300, origCompareAt: null, salePrice: 910 };
  const p = planVariant(rec, { price: 910, compareAtPrice: 1300 }, 50, 1300, 10);
  assert.ok(p.kind === "set" && p.price === 650 && p.record.origPrice === 1300 && p.record.salePrice === 650);
  assert.deepEqual(planVariant(rec, { price: 910, compareAtPrice: 1300 }, 30, 1300, 10), { kind: "none" });
});

test("back to 0: restores exactly what was there before the sale", () => {
  const rec = { origPrice: 900, origCompareAt: 1300, salePrice: 650 };
  const p = planVariant(rec, { price: 650, compareAtPrice: 1300 }, 0, 1300, 10);
  assert.deepEqual(p, { kind: "set", price: 900, compareAtPrice: 1300, record: { origPrice: 900, origCompareAt: 1300, salePrice: null } });
  assert.deepEqual(planVariant(fresh, { price: 1300, compareAtPrice: null }, 0, 1300, 10), { kind: "none" });
});

test("repriced by hand during the sale: left alone, and let go of at the end", () => {
  const rec = { origPrice: 1300, origCompareAt: null, salePrice: 910 };
  assert.deepEqual(planVariant(rec, { price: 799, compareAtPrice: 1300 }, 50, 1300, 10), { kind: "kept", release: false });
  assert.deepEqual(planVariant(rec, { price: 799, compareAtPrice: 1300 }, 0, 1300, 10), { kind: "kept", release: true });
});

test("retry after a crash between recording and writing: starts over, original intact", () => {
  // Recorded 910 as ours, but Shopify never took it: still the original.
  const rec = { origPrice: 1300, origCompareAt: null, salePrice: 910 };
  const p = planVariant(rec, { price: 1300, compareAtPrice: null }, 30, 1300, 10);
  assert.ok(p.kind === "set" && p.price === 910 && p.record.origPrice === 1300);
  // …and the write DID land: same price, nothing to do; the record still holds 1300.
  assert.deepEqual(planVariant(rec, { price: 910, compareAtPrice: 1300 }, 30, 1300, 10), { kind: "none" });
});

// ---- a write that may not have landed ---------------------------------------
import { resolvePending } from "./discounts";

test("crash mid round change: landed → the new price is ours; not landed → the old one still is", () => {
  const rec = { origPrice: 1300, origCompareAt: null, salePrice: 910, pendingPrice: 650, pendingRestore: false };
  const landed = resolvePending(rec, 650);
  assert.equal(landed.salePrice, 650);
  assert.deepEqual(planVariant(landed, { price: 650, compareAtPrice: 1300 }, 50, null, 10), { kind: "none" });
  const notLanded = resolvePending(rec, 910);
  assert.equal(notLanded.salePrice, 910);
  const retry = planVariant(notLanded, { price: 910, compareAtPrice: 1300 }, 50, null, 10);
  assert.ok(retry.kind === "set" && retry.price === 650 && retry.record.origPrice === 1300);
});

test("crash mid restore: landed → released; not landed → still ours and restored again", () => {
  const rec = { origPrice: 1300, origCompareAt: null, salePrice: 910, pendingPrice: 1300, pendingRestore: true };
  const landed = resolvePending(rec, 1300);
  assert.equal(landed.salePrice, null);
  assert.deepEqual(planVariant(landed, { price: 1300, compareAtPrice: null }, 0, null, 10), { kind: "none" });
  const notLanded = resolvePending(rec, 910);
  assert.equal(notLanded.salePrice, 910);
  const retry = planVariant(notLanded, { price: 910, compareAtPrice: 1300 }, 0, null, 10);
  assert.ok(retry.kind === "set" && retry.price === 1300 && retry.compareAtPrice === null && retry.record.salePrice === null);
});

test("crash on first touch: landed → ours with the original kept; not landed → fresh", () => {
  const rec = { origPrice: 1300, origCompareAt: null, salePrice: null, pendingPrice: 910, pendingRestore: false };
  const landed = resolvePending(rec, 910);
  assert.equal(landed.salePrice, 910);
  const end = planVariant(landed, { price: 910, compareAtPrice: 1300 }, 0, null, 10);
  assert.ok(end.kind === "set" && end.price === 1300);
  assert.equal(resolvePending(rec, 1300).salePrice, null);
});

test("titles do not repeat the style", async () => {
  const { productTitle } = await import("./eligible");
  assert.equal(productTitle("Championship Ring", "Championship Ring"), "Championship Ring");
  assert.equal(productTitle("Kai", "Japan Black"), "Kai Japan Black");
  assert.equal(productTitle("Kai", "Kai Japan Black"), "Kai Japan Black");
});

// ---- sell-out ---------------------------------------------------------------
import { sellThrough, weeklyRateAt, weeksToSellOut } from "./discounts";

test("sell-through over the window", () => {
  assert.equal(sellThrough(10, 30), 0.25);
  assert.equal(sellThrough(0, 0), null);
});

test("weeks to sell out move with the discount", () => {
  // 8 sold in 28 days = 2 a week at full price; 20 on hand = 10 weeks.
  assert.equal(weeksToSellOut(20, weeklyRateAt(8, 0, 0, 2)), 10);
  // 25% off with elasticity 2: 2 / 0.75² = 3.56 a week → 5.6 weeks.
  assert.ok(Math.abs(weeksToSellOut(20, weeklyRateAt(8, 0, 25, 2)) - 5.625) < 1e-9);
  // 50% off: 4× → 2.5 weeks.
  assert.ok(Math.abs(weeksToSellOut(20, weeklyRateAt(8, 0, 50, 2)) - 2.5) < 1e-9);
  // Already at 30% off when those sales happened: 30% again changes nothing.
  assert.equal(weeksToSellOut(20, weeklyRateAt(8, 30, 30, 2)), 10);
});

test("no sales is 'never', no stock is 'sold out'", () => {
  assert.equal(weeksToSellOut(5, weeklyRateAt(0, 0, 50, 2)), Infinity);
  assert.equal(weeksToSellOut(0, weeklyRateAt(3, 0, 0, 2)), 0);
});

test("gender: style first, unisex flag, then MEN/WOMEN tags", async () => {
  const { genderOf } = await import("./eligible");
  assert.equal(genderOf("men", false, []), "Men");
  assert.equal(genderOf("women", true, []), "Unisex");
  assert.equal(genderOf(null, false, ["MEN", "MEN_Shirt", "WOMEN", "WOMEN_Shirt"]), "Unisex");
  assert.equal(genderOf(null, false, ["WOMEN_Scarf"]), "Women");
  assert.equal(genderOf(null, false, ["CORE"]), null);
});

test("the sales window sets the weekly pace", () => {
  // 90 sold over 90 days = 7 a week; 70 on hand = 10 weeks.
  assert.ok(Math.abs(weeklyRateAt(90, 0, 0, 2, 90) - 7) < 1e-9);
  assert.ok(Math.abs(weeksToSellOut(70, weeklyRateAt(90, 0, 0, 2, 90)) - 10) < 1e-9);
  // Same 90 sold over 30 days is three times the pace.
  assert.ok(Math.abs(weeklyRateAt(90, 0, 0, 2, 30) - 21) < 1e-9);
});

// ---- separate launches per channel ------------------------------------------
import { channelRounds, roundStateFor } from "./discounts";

test("round 1 online a day before the stores; round 2 together", () => {
  const d = (s: string) => new Date(s);
  const rounds = [
    { number: 1, state: "SCHEDULED" as const, startsAt: d("2026-12-26T06:00:00Z"), storesStartsAt: d("2026-12-27T09:00:00Z") },
    { number: 2, state: "SCHEDULED" as const, startsAt: d("2027-01-05T06:00:00Z"), storesStartsAt: null },
  ];
  assert.deepEqual(channelRounds(rounds, d("2026-12-25T12:00:00Z")), { online: null, stores: null });
  const day1 = channelRounds(rounds, d("2026-12-26T12:00:00Z"));
  assert.deepEqual(day1, { online: 1, stores: null });
  assert.equal(roundStateFor(rounds[0], day1), "LIVE");
  assert.equal(roundStateFor(rounds[1], day1), "SCHEDULED");
  assert.deepEqual(channelRounds(rounds, d("2026-12-27T12:00:00Z")), { online: 1, stores: 1 });
  const r2 = channelRounds(rounds, d("2027-01-05T12:00:00Z"));
  assert.deepEqual(r2, { online: 2, stores: 2 });
  assert.equal(roundStateFor(rounds[0], r2), "DONE");
  assert.equal(roundStateFor(rounds[1], r2), "LIVE");
});

test("a draft round never goes live", () => {
  const rounds = [{ number: 1, state: "DRAFT" as const, startsAt: new Date(0), storesStartsAt: null }];
  assert.deepEqual(channelRounds(rounds, new Date()), { online: null, stores: null });
});

test("next season's products are upcoming; this and older seasons are not", async () => {
  const { isUpcoming } = await import("./eligible");
  // Tests run in the calendar's FW26 (December 2026) unless SELLING_SEASON is set.
  if (process.env.SELLING_SEASON) return;
  assert.equal(isUpcoming(["SS27"]), true);
  assert.equal(isUpcoming(["CONTINUITY", "FW26"]), false);
  assert.equal(isUpcoming(["CONTINUITY"], ["SS25"]), false);
  assert.equal(isUpcoming(["CONTINUITY"]), false);
});

test("tags go on products discounted in the next round before the sale starts, and come off those that drop out", async () => {
  const { planTags } = await import("./run");
  const base = { fullPrice: 1000 as unknown as never, shopifyProductId: "gid://p", appliedPercent: null, tagsAdded: [] as string[], excluded: false };
  const items = [
    { ...base, id: "a", discounts: [{ roundId: "r1", percentOff: 30 }] },
    { ...base, id: "b", discounts: [{ roundId: "r2", percentOff: 40 }] }, // only from round 2
    { ...base, id: "c", discounts: [{ roundId: "r1", percentOff: 20 }], excluded: true, tagsAdded: ["SALE"] }, // taken off: untag
    { ...base, id: "d", discounts: [{ roundId: "r1", percentOff: 20 }], shopifyProductId: null }, // stores only
    { ...base, id: "e", discounts: [], tagsAdded: ["SALE"], appliedPercent: 30 }, // price live: keep
  ];
  const before = planTags(items, rounds, null);
  assert.equal(before.upcoming, 1);
  assert.deepEqual(before.add.map((i) => i.id), ["a"]);
  assert.deepEqual(before.remove.map((i) => i.id), ["c"]);
  // Round 1 live: round 2's products can be tagged ahead too.
  assert.deepEqual(planTags(items, rounds, 1).add.map((i) => i.id), ["a", "b"]);
  // Remove mode takes off ours, but never from a product whose sale price is live.
  assert.deepEqual(planTags(items, rounds, null, "remove").remove.map((i) => i.id), ["c"]);
});

test("re-suggest: a product that will clear anyway holds; an overstocked one ramps; never below what it carries", async () => {
  const { bestPath, blend, observedRate } = await import("./suggest");
  const rounds = [{ weeks: 1.3, max: 50 }, { weeks: 2, max: 60 }, { weeks: 0.9, max: 60 }, { weeks: 0.7, max: 70 }];
  // Sells 10/wk at full price with 20 left: it clears at 20%, so deeper only gives money away.
  const fast = bestPath({ rate: 10, stock: 20, full: 2000, cost: 350, core: false, current: 20, rounds });
  assert.equal(fast.path[0], 20);
  // 1/wk with 200 in stock: go deep, step by step, within the caps.
  const slow = bestPath({ rate: 1, stock: 200, full: 2000, cost: 350, core: false, current: 20, rounds });
  assert.ok(slow.path[0] > 20 && slow.path[0] <= 50);
  for (let i = 1; i < slow.path.length; i++) assert.ok(slow.path[i] >= slow.path[i - 1] && slow.path[i] <= rounds[i].max);
  // Carried deeper than the cap: hold, never go back up in price.
  assert.equal(bestPath({ rate: 1, stock: 5, full: 2000, cost: 350, core: false, current: 55, rounds }).path[0], 55);
  // A core product keeps 75% of its cost if left: less reason to go deep than a seasonal one.
  const core = bestPath({ rate: 1, stock: 200, full: 2000, cost: 900, core: true, current: 20, rounds });
  const seasonal = bestPath({ rate: 1, stock: 200, full: 2000, cost: 900, core: false, current: 20, rounds });
  assert.ok(core.path[0] <= seasonal.path[0]);
  // 6 sold in a week at 30% (lift 2.45) ≈ 2.4/wk at full price; one week of data weighs half against two of prior.
  assert.ok(Math.abs(observedRate(6, 1, 30) - 6 / 2.45) < 1e-9);
  assert.ok(Math.abs(blend(3, 1, 0) - 1) < 1e-9);
});

test("re-suggest: from full price the first step is 15%; clearance trades a little profit for more units", async () => {
  const { bestPath } = await import("./suggest");
  const rounds = [{ weeks: 1.3, max: 50 }, { weeks: 2, max: 60 }, { weeks: 0.9, max: 60 }, { weeks: 0.7, max: 70 }];
  const x = { rate: 1, stock: 200, full: 2000, cost: 350, core: false, current: 0, rounds };
  for (const p of [bestPath(x), bestPath(x, 0.1)]) assert.ok(p.path.every((d) => d === 0 || d >= 15));
  const pure = bestPath({ ...x, current: 40 });
  const clear = bestPath({ ...x, current: 40 }, 0.1);
  assert.ok(clear.sold > pure.sold && clear.value >= pure.value * 0.9 - 1e-6);
  assert.ok(clear.path.at(-1)! > 40);
});

test("category tags: footwear and accessories follow the shop's own collections", async () => {
  const { categoryTag, saleTagsFor } = await import("./run");
  for (const c of ["Shoe Men", "Sneaker Unisex", "Boots unisex", "Sandal Women", "Shoes women", "Boot Men"]) assert.equal(categoryTag(c), "SALE_FOOTWEAR", c);
  for (const c of ["Socks Men", "Sunglasses", "Cap", "Hat", "Beanie", "Scarf", "Gloves Women", "Home", "Apothecary Unisex", "Care", "Clothing Care", "Books"]) assert.equal(categoryTag(c), "SALE_AC", c);
  for (const c of ["Jacket", "Shirt", "Jeans", "Knitwear", "Coat", "T-Shirt", "Leather Jacket", "Outerwear", "Dress", null]) assert.equal(categoryTag(c), null, String(c));
  assert.deepEqual(saleTagsFor(["SALE_FW26"], "Shoe Men"), ["SALE_FW26", "SALE_FOOTWEAR"]);
  assert.deepEqual(saleTagsFor(["SALE_FW26"], "Jeans"), ["SALE_FW26"]);
  assert.deepEqual(saleTagsFor([], "Shoe Men"), []);
});

test("store sale price follows the set-list, never above what this sale sent", async () => {
  const { storeSalePrice } = await import("./run");
  // Till agrees with the list.
  assert.equal(storeSalePrice({ listFull: 4500, tillFull: 4500, pct: 20, rounding: 10, lastSent: null }), 3600);
  // Till's full price higher than the list's: the list wins (lower).
  assert.equal(storeSalePrice({ listFull: 4500, tillFull: 4900, pct: 20, rounding: 10, lastSent: 3920 }), 3600);
  // Till lower than the list: the list's price would go above what this sale sent → hold.
  assert.equal(storeSalePrice({ listFull: 4400, tillFull: 4000, pct: 20, rounding: 10, lastSent: 3200 }), 3200);
  // Not below the till's own full price: nothing to mark down.
  assert.equal(storeSalePrice({ listFull: 5000, tillFull: 3000, pct: 10, rounding: 10, lastSent: null }), null);
  // No list price: the till's own.
  assert.equal(storeSalePrice({ listFull: null, tillFull: 1000, pct: 30, rounding: 10, lastSent: null }), 700);
  // Till price 0 (broken row): left alone.
  assert.equal(storeSalePrice({ listFull: 2700, tillFull: 0, pct: 30, rounding: 10, lastSent: null }), null);
});
