// READ-ONLY: what a flash sale would do now. Nothing is written.
//   npx dotenv -e .env.local -- npx tsx --tsconfig tsconfig.json scripts/flash-preview.ts --skus A,B --vendors Livid --tags x --percent 30
import { planFlashSale } from "../src/lib/flash-sales/select";
const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1].split(",").filter(Boolean) : [];
};
(async () => {
  const t0 = Date.now();
  const plan = await planFlashSale({
    selection: { skus: arg("skus"), collectionIds: arg("collections"), vendors: arg("vendors"), productTypes: arg("types"), tags: arg("tags") },
    percentOff: Number(arg("percent")[0] ?? 30),
    rounding: 10,
    channels: ["SHOPIFY", "SITOO"],
  });
  console.log(plan.totals, "unknown:", plan.unknownSkus, `${Date.now() - t0}ms`);
  for (const p of plan.products.slice(0, Number(arg("show")[0] ?? 10)))
    console.log(p.online, "|", p.title, "|", p.notes.join("; "), "|", p.variants.slice(0, 2).map((v) => `${v.sku} ${v.origPrice}->${v.salePrice} / sitoo ${v.sitooPrice}->${v.sitooSalePrice}`).join(" ; "));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
