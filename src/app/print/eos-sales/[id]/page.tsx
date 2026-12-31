import { storeSheet, type SheetCard } from "@/lib/eos-sales/sheets";
import { SheetControls } from "@/components/eos-sales/sheet-controls";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

// The store sheets: a printable view of one round for the shop managers who
// build the sale on the floor. Save as PDF from the browser's print dialog.
// One section per brand: Livid, then footwear brands, then the rest.
export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const q = await searchParams;
  const store = q.store || null;
  const changedOnly = q.changed === "1";
  const d = await storeSheet(id, { round: Number(q.round) || null, store, changedOnly });
  if (!d) return <div className="p-8">Sale not found</div>;

  // One section per brand, so the sheet follows the floor: Livid first, then
  // the footwear brands (most of the brand's products are shoes), then the rest,
  // each A–Z. Inside Livid: men, women, unisex, then garment type in rack
  // order (outerwear → knit → shirts → tees → dresses/skirts → bottoms →
  // accessories), then name — sorted, with no sub-headings, so no space is lost.
  // Other brands: A–Z by name.
  const shoe = (c: string | null) => /shoe|sneaker|boot|sandal/i.test(c ?? "");
  const byName = (a: SheetCard, b: SheetCard) => a.title.localeCompare(b.title, "nb");
  const GENDER: Record<string, number> = { men: 0, women: 1, unisex: 2 };
  const TYPES = ["coat", "outerwear", "leather jacket", "jacket", "vest", "suiting", "knitwear", "sweater", "jersey", "sweatshirt", "shirt", "longsleeve", "t-shirt", "singlet", "dress", "skirt", "jeans", "trouser", "scarf", "beanie", "hat", "cap"];
  const type = (c: string | null) => { const i = TYPES.indexOf((c ?? "").trim().toLowerCase()); return i < 0 ? TYPES.length : i; };
  const livid = (a: SheetCard, b: SheetCard) =>
    (GENDER[(a.gender ?? "").toLowerCase()] ?? 3) - (GENDER[(b.gender ?? "").toLowerCase()] ?? 3) ||
    type(a.category) - type(b.category) || (a.category ?? "").localeCompare(b.category ?? "", "nb") || byName(a, b);
  const byBrand = new Map<string, SheetCard[]>();
  for (const c of d.cards) byBrand.set(c.brand, [...(byBrand.get(c.brand) ?? []), c]);
  const tier = (brand: string, cards: SheetCard[]) =>
    /^livid$/i.test(brand) ? 0 : cards.filter((c) => shoe(c.category)).length * 2 > cards.length ? 1 : 2;
  const groups = [...byBrand]
    .map(([brand, cards]) => ({ brand, tier: tier(brand, cards), cards: cards.sort(tier(brand, cards) === 0 ? livid : byName) }))
    .sort((a, b) => a.tier - b.tier || a.brand.localeCompare(b.brand, "nb"))
    .map((g) => ({ key: `brand:${g.brand}`, brand: g.brand, cards: g.cards, note: null as string | null }));
  // From round 2: what changed goes first, so the floor can start there. "New on
  // sale" (not discounted last round) and "New prices" (discount changed), in
  // the same order as the brand sections below. The whole round follows, so the
  // changed products appear twice; with "only price changes" the round is left out.
  const ordered = groups.flatMap((g) => g.cards);
  const later = !!d.round && d.round.number > 1;
  const changeSections = later
    ? [
        { key: "new", brand: "New on sale", cards: ordered.filter((c) => !(c.previous > 0)), note: "Not on sale last round." },
        { key: "changed", brand: "New prices", cards: ordered.filter((c) => c.previous > 0 && c.percent !== c.previous), note: "Discount changed since last round — swap the price tag." },
      ].filter((x) => x.cards.length)
    : [];
  // Small copies through Next's image resizer: full-size originals made a
  // 53-product sheet 38 MB. Threadflow images go through their own proxy.
  const thumb = (u: string) => u.startsWith("/api/external/") ? `/api/catalog/tf-image?ref=${encodeURIComponent(u)}` : (/^https:\/\/(cdn\.shopify\.com|[^/]+\.public\.blob\.vercel-storage\.com)\//.test(u) ? `/_next/image?url=${encodeURIComponent(u.replace(/_\d+x(\.\w+)(\?|$)/, "$1$2"))}&w=384&q=75` : u);
  const kr = (n: number) => `${Math.round(n).toLocaleString("nb-NO")} kr`;
  const start = d.round?.storesStartsAt ? new Date(d.round.storesStartsAt).toLocaleString("nb-NO", { timeZone: "Europe/Oslo", dateStyle: "long", timeStyle: "short" }) : null;
  const pieces = d.cards.reduce((n, c) => n + c.qty, 0);
  const card = (c: SheetCard) => (
    <div key={c.id} className="card flex flex-col border border-line p-2 text-[11px] leading-tight">
      <div className="relative mb-2 aspect-[3/4] w-full overflow-hidden bg-hover">
        {c.imageRef && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumb(c.imageRef)} alt="" loading="eager" className="h-full w-full object-cover" />
        )}
        <div className="absolute left-0 top-0 bg-ink px-2 py-1 text-body text-paper">−{c.percent}%</div>
        {later && c.percent !== c.previous && (
          <div className="absolute bottom-0 left-0 right-0 bg-paper/90 px-1.5 py-0.5 text-[10px] uppercase">
            {c.previous > 0 ? `New price — was −${c.previous}%` : "New in the sale"}
          </div>
        )}
      </div>
      <div className="font-medium">{c.title}</div>
      <div className="text-[9px] text-muted-foreground">{c.brand} · {c.sku}</div>
      <div className="mt-1.5 flex flex-wrap items-baseline gap-x-1.5">
        <span className="whitespace-nowrap text-body">{kr(c.salePrice)}</span>
        <span className="whitespace-nowrap text-muted-foreground line-through">{kr(c.fullPrice)}</span>
      </div>
      <div className="mt-auto flex items-center justify-end gap-1 pt-1.5 text-[9px] text-muted-foreground">
        <span className="inline-block h-3 w-3 border border-line" /> done
      </div>
    </div>
  );

  return (
    <div className="mx-auto max-w-[1100px] p-8 text-ink print:max-w-none print:p-0">
      <style>{`
        @page { size: A4; margin: 10mm; }
        @media print {
          .no-print { display: none !important; }
          body { -webkit-print-color-adjust: exact; print-color-adjust: exact; background: white; }
        }
        .card { break-inside: avoid; }
        .subhead { break-after: avoid; }
      `}</style>
      <SheetControls saleId={d.sale.id} rounds={d.rounds} round={d.round?.number ?? null} stores={d.stores} store={store} changedOnly={changedOnly} />

      <header className="mb-6 border-b border-ink pb-3">
        <div className="font-display text-page uppercase">{d.sale.name} — {d.round?.name ?? "no round"}</div>
        <div className="mt-1 text-body">
          {store ?? "All stores"}
          {start && ` · in the stores from ${start}`}
          {` · ${d.cards.length} products, ${pieces} pieces`}
          {changedOnly && " · only products whose price changes this round"}
          {later && !changedOnly && ` · ${changeSections.reduce((n, x) => n + x.cards.length, 0)} changed, shown first`}
        </div>
        <div className="mt-1 text-meta text-muted-foreground">
          Sale price = the till&apos;s full price less the discount, rounded to {d.sale.rounding} kr. Stock from Loom {d.readAt.toLocaleString("nb-NO", { timeZone: "Europe/Oslo" })}. The till decides at checkout.
        </div>
      </header>

      {!d.cards.length && <p>No discounted products with stock {store ? `in ${store}` : "in the stores"} in this round.</p>}

      {[...changeSections, ...(changedOnly ? [] : groups)].map(({ key, brand, cards, note }) => (
        <section key={key} className="brand mb-6">
          <h2 className="subhead mb-2 border-b border-ink pb-1 font-display text-section uppercase">{brand} <span className="text-body text-muted-foreground">({cards.length})</span></h2>
          {note && <p className="mb-2 text-meta text-muted-foreground">{note}</p>}
          <div className="grid grid-cols-6 gap-2">{cards.map(card)}</div>
        </section>
      ))}
    </div>
  );
}
