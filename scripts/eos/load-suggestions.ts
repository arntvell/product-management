// Load the pricing model's suggested discounts into a round of an end-of-season
// sale. Suggestions are advice only: they show in the set-list's "Suggested"
// column and reach nothing until a person uses one. Replaces the round's
// earlier suggestions for the products in the file; touches no discounts.
//
//   npx dotenv -e .env.local -- npx tsx --tsconfig tsconfig.json scripts/eos/load-suggestions.ts \
//     <saleId> <roundNumber> <suggestions.json> ["method note"] [--apply]
//
// suggestions.json: { "<colourway SKU>": { "p": 25 | null, "why": "one line" } }
// Without --apply it only reports what it would write.
import { readFileSync } from "node:fs";
import { prisma } from "../../src/lib/db";

(async () => {
  const args = process.argv.slice(2).filter((a) => a !== "--apply");
  const apply = process.argv.includes("--apply");
  const [saleId, roundNo, file, note] = args;
  if (!saleId || !roundNo || !file) throw new Error("usage: <saleId> <roundNumber> <file.json> [note] [--apply]");
  const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, { p: number | null; why: string }>;
  const round = await prisma.eosRound.findFirstOrThrow({ where: { saleId, number: Number(roundNo) } });
  const items = await prisma.eosItem.findMany({ where: { saleId }, select: { id: true, colorwaySku: true } });
  const bySku = new Map(items.map((i) => [i.colorwaySku.toUpperCase(), i.id]));
  const rows: { itemId: string; roundId: string; percentOff: number | null; reason: string }[] = [];
  const missing: string[] = [];
  for (const [sku, s] of Object.entries(data)) {
    const itemId = bySku.get(sku.toUpperCase());
    if (!itemId) { missing.push(sku); continue; }
    if (s.p != null && (!Number.isInteger(s.p) || s.p < 0 || s.p > 90)) throw new Error(`${sku}: bad percent ${s.p}`);
    rows.push({ itemId, roundId: round.id, percentOff: s.p, reason: String(s.why).slice(0, 500) });
  }
  const dist = new Map<string, number>();
  for (const r of rows) dist.set(String(r.percentOff ?? "none"), (dist.get(String(r.percentOff ?? "none")) ?? 0) + 1);
  console.log(`Round ${round.number} (${round.id}): ${rows.length} suggestions`, Object.fromEntries([...dist].sort()), missing.length ? `· ${missing.length} SKUs not on the sale: ${missing.slice(0, 10).join(", ")}` : "");
  if (!apply) { console.log("Dry run — add --apply to write."); return; }
  await prisma.$transaction([
    prisma.eosSuggestion.deleteMany({ where: { roundId: round.id, itemId: { in: rows.map((r) => r.itemId) } } }),
    prisma.eosSuggestion.createMany({ data: rows }),
    prisma.eosRound.update({ where: { id: round.id }, data: { suggestedAt: new Date(), suggestNote: note ?? null } }),
  ]);
  console.log("Written.");
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
