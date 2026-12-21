// READ-ONLY: who would be on an end-of-season set-list now, and what a flat
// discount would do to each size online and in the stores. Nothing is written.
//   npx dotenv -e .env.local -- npx tsx --tsconfig tsconfig.json scripts/eos/preview.ts [percent]
import { eosCandidates } from "../../src/lib/eos-sales/eligible";
import { planVariant, eosSalePrice } from "../../src/lib/eos-sales/discounts";
import { fetchProducts, sitooStandardPrices } from "../../src/lib/flash-sales/select";
(async () => {
  const pct = Number(process.argv[2] ?? 30);
  const t0 = Date.now();
  const { rows, salesError, fallbackPrices } = await eosCandidates();
  const by = (k: (r: (typeof rows)[number]) => string) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(k(r), (m.get(k(r)) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  };
  console.log(`${rows.length} products in ${Date.now() - t0}ms; sales ${salesError ?? "ok"}`);
  console.log("reason:", by((r) => r.reason));
  console.log("season:", by((r) => r.season ?? "—").slice(0, 14));
  console.log("no image:", rows.filter((r) => !r.imageRef).length, "| not on Shopify:", rows.filter((r) => !r.shopifyProductId).length);
  console.log("priced from another season's MSRP:", fallbackPrices.length, fallbackPrices.slice(0, 8));

  const standard = await sitooStandardPrices();
  const live = new Map((await fetchProducts(rows.map((r) => r.shopifyProductId).filter((x): x is string => !!x))).map((p) => [p.id, p]));
  const o = { sizes: 0, set: 0, raised: 0, fullMismatch: 0, alreadyReduced: 0, liveNoRecord: 0, sitooSkus: 0, sitooMismatch: 0, notLive: 0 };
  const ex = { raised: [] as string[], fullMismatch: [] as string[], sitooMismatch: [] as string[], liveNoRecord: [] as string[] };
  for (const r of rows) {
    const skus = new Set(r.skus.map((s) => s.toUpperCase()));
    for (const s of r.skus) {
      const st = standard.get(s.toUpperCase());
      if (!st) continue;
      o.sitooSkus++;
    }
    const lp = r.shopifyProductId ? live.get(r.shopifyProductId) : undefined;
    if (!lp) continue;
    if (lp.status !== "ACTIVE") o.notLive++;
    for (const lv of lp.variants) {
      o.sizes++;
      if (lv.sku && !skus.has(lv.sku.toUpperCase())) { o.liveNoRecord++; if (ex.liveNoRecord.length < 6) ex.liveNoRecord.push(`${lv.sku} (${r.colorwaySku})`); }
      const price = Number(lv.price), cmp = lv.compareAtPrice ? Number(lv.compareAtPrice) : null;
      if (cmp && cmp > price) o.alreadyReduced++;
      const plan = planVariant({ origPrice: null, origCompareAt: null, salePrice: null }, { price, compareAtPrice: cmp }, pct, null, 10);
      if (plan.kind === "none" && plan.note) { o.raised++; if (ex.raised.length < 8) ex.raised.push(`${lv.sku} left at ${price}`); }
      if (plan.kind !== "set") continue;
      o.set++;

      const liveFull = Math.max(price, cmp ?? 0);
      // Online full vs the till's: where they differ, the two channels' sale prices differ too.
      const till = lv.sku ? standard.get(lv.sku.toUpperCase())?.price : undefined;
      if (till != null && till !== liveFull) { o.fullMismatch++; if (ex.fullMismatch.length < 8) ex.fullMismatch.push(`${lv.sku} online full ${liveFull} vs till ${till}`); }
    }
  }
  console.log(`\nAt a flat ${pct}% (example sale price for 1000 kr: ${eosSalePrice(1000, pct, 10)}):`, o);
  console.log(ex);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
