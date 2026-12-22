import { storeSheet, type SheetCard } from "@/lib/eos-sales/sheets";
import { SheetControls } from "@/components/eos-sales/sheet-controls";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

// The store sheets: a printable view of one round for the shop managers who
// build the sale on the floor. Save as PDF from the browser's print dialog.
// Grouped brand → gender → category; each brand starts a new page.
export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const q = await searchParams;
  const store = q.store || null;
  const changedOnly = q.changed === "1";
  const d = await storeSheet(id, { round: Number(q.round) || null, store, changedOnly });
  if (!d) return <div className="p-8">Sale not found</div>;

  // Brand, then gender (Men, Women, the rest), then category: one rack at a time.
  const g = (x: string | null) => ({ Men: 0, Women: 1, Unisex: 2 } as Record<string, number>)[x ?? ""] ?? 3;
  const sorted = [...d.cards].sort((a, b) =>
    a.brand.localeCompare(b.brand) || g(a.gender) - g(b.gender) || (a.category ?? "~").localeCompare(b.category ?? "~") || a.title.localeCompare(b.title));
  const groups = new Map<string, Map<string, SheetCard[]>>();
  for (const c of sorted) {
    const sub = [c.gender, c.category].filter(Boolean).join(" · ") || "Other";
    const b = groups.get(c.brand) ?? new Map<string, SheetCard[]>();
    b.set(sub, [...(b.get(sub) ?? []), c]);
    groups.set(c.brand, b);
  }
  // Small copies through Next's image resizer: full-size originals made a
  // 53-product sheet 38 MB. Threadflow images go through their own proxy.
  const thumb = (u: string) => u.startsWith("/api/external/") ? `/api/catalog/tf-image?ref=${encodeURIComponent(u)}` : (/^https:\/\/(cdn\.shopify\.com|[^/]+\.public\.blob\.vercel-storage\.com)\//.test(u) ? `/_next/image?url=${encodeURIComponent(u.replace(/_\d+x(\.\w+)(\?|$)/, "$1$2"))}&w=384&q=70` : u);
  const kr = (n: number) => `${Math.round(n).toLocaleString("nb-NO")} kr`;
  const start = d.round?.storesStartsAt ? new Date(d.round.storesStartsAt).toLocaleString("nb-NO", { timeZone: "Europe/Oslo", dateStyle: "long", timeStyle: "short" }) : null;
  const pieces = d.cards.reduce((n, c) => n + c.qty, 0);

  return (
    <div className="mx-auto max-w-[1100px] p-8 text-ink print:max-w-none print:p-0">
      <style>{`
        @page { size: A4; margin: 10mm; }
        @media print {
          .no-print { display: none !important; }
          .brand + .brand { break-before: page; }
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
        </div>
        <div className="mt-1 text-meta text-muted-foreground">
          Sale price = the till&apos;s full price less the discount, rounded to {d.sale.rounding} kr. Stock from Loom {d.readAt.toLocaleString("nb-NO", { timeZone: "Europe/Oslo" })}. The till decides at checkout.
        </div>
      </header>

      {!d.cards.length && <p>No discounted products with stock {store ? `in ${store}` : "in the stores"} in this round.</p>}

      {[...groups].map(([brand, subs]) => (
        <section key={brand} className="brand mb-8">
          <h2 className="subhead mb-3 font-display text-section uppercase">{brand}</h2>
          {[...subs].map(([sub, cards]) => (
            <div key={sub} className="mb-5">
              <h3 className="subhead mb-2 border-b border-line pb-1 text-body uppercase tracking-wide">{sub} <span className="text-muted-foreground">({cards.length})</span></h3>
              <div className="grid grid-cols-5 gap-2.5">
                {cards.map((c) => (
                  <div key={c.id} className="card flex flex-col border border-line p-2 text-[11px] leading-tight">
                    <div className="relative mb-2 aspect-[3/4] w-full overflow-hidden bg-hover">
                      {c.imageRef && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={thumb(c.imageRef)} alt="" loading="eager" className="h-full w-full object-cover" />
                      )}
                      <div className="absolute left-0 top-0 bg-ink px-2 py-1 text-body text-paper">−{c.percent}%</div>
                      {d.round && d.round.number > 1 && c.percent !== c.previous && (
                        <div className="absolute bottom-0 left-0 right-0 bg-paper/90 px-1.5 py-0.5 text-[10px] uppercase">
                          {c.previous > 0 ? `New price — was −${c.previous}%` : "New in the sale"}
                        </div>
                      )}
                    </div>
                    <div className="font-medium">{c.title}</div>
                    <div className="text-[9px] text-muted-foreground">{c.sku}</div>
                    <div className="mt-1.5 flex items-baseline gap-2">
                      <span className="text-body">{kr(c.salePrice)}</span>
                      <span className="text-muted-foreground line-through">{kr(c.fullPrice)}</span>
                    </div>
                    <div className="mt-1 text-[10px] text-muted-foreground">{c.sizes.map((s) => `${s.size}: ${s.qty}`).join(" · ")}</div>
                    <div className="mt-auto flex items-center justify-end gap-1 pt-1.5 text-[9px] text-muted-foreground">
                      <span className="inline-block h-3 w-3 border border-line" /> done
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
