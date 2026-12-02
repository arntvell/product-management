// READ-ONLY: what a flash sale would do now. Nothing is written.
//   npx dotenv -e .env.local -- npx tsx --tsconfig tsconfig.json scripts/flash-preview.ts <SKU,...> [percent]
import { planFlashSale } from "../src/lib/flash-sales/select";
(async () => {
  const skus = (process.argv[2] ?? "").split(",").filter(Boolean);
  const plan = await planFlashSale({
    selection: { skus, collectionIds: [], vendors: [], productTypes: [], tags: [] },
    percentOff: Number(process.argv[3] ?? 30),
    rounding: 10,
    channels: ["SHOPIFY", "SITOO"],
  });
  console.log(plan.totals, "unknown:", plan.unknownSkus);
  for (const p of plan.products)
    console.log(p.online, p.title, p.notes.join("; "), p.variants.slice(0, 3).map((v) => `${v.sku} ${v.origPrice}->${v.salePrice} | sitoo ${v.sitooPrice}->${v.sitooSalePrice}`).join(" ; "));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
