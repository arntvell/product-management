"use client";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";

/** The store sheets' controls: round, store, only changed, and Save as PDF. Hidden when printed. */
export function SheetControls({ saleId, rounds, round, stores, store, changedOnly }: {
  saleId: string;
  rounds: { number: number; name: string }[];
  round: number | null;
  stores: string[];
  store: string | null;
  changedOnly: boolean;
}) {
  const router = useRouter();
  const go = (next: { round?: number | null; store?: string | null; changed?: boolean }) => {
    const p = new URLSearchParams();
    const r = next.round !== undefined ? next.round : round;
    const s = next.store !== undefined ? next.store : store;
    const c = next.changed !== undefined ? next.changed : changedOnly;
    if (r) p.set("round", String(r));
    if (s) p.set("store", s);
    if (c) p.set("changed", "1");
    router.push(`/print/eos-sales/${saleId}?${p}`);
  };
  return (
    <div className="no-print mb-6 flex flex-wrap items-center gap-3 border border-line bg-offwhite p-3 text-body">
      <Link href={`/catalog/eos-sales/${saleId}`} className="mr-2 underline">← Back to the sale</Link>
      <label className="flex items-center gap-2">Round
        <select className="h-9 border border-line bg-paper px-2" value={round ?? ""} onChange={(e) => go({ round: Number(e.target.value) })}>
          {rounds.map((r) => <option key={r.number} value={r.number}>{r.name}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-2">Store
        <select className="h-9 border border-line bg-paper px-2" value={store ?? ""} onChange={(e) => go({ store: e.target.value || null })}>
          <option value="">All stores</option>
          {stores.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={changedOnly} onChange={(e) => go({ changed: e.target.checked })} />
        Only price changes this round
      </label>
      <Button className="ml-auto" onClick={() => window.print()}>Save as PDF</Button>
    </div>
  );
}
