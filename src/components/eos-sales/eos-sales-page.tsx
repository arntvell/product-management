"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/ui/status-badge";
import { gridHead, gridRow } from "@/components/ui/grid";
import { SALE_BADGE, fmtWhen } from "./shared";

interface SaleRow {
  id: string;
  name: string;
  state: keyof typeof SALE_BADGE;
  endsAt: string | null;
  createdAt: string;
  rounds: { id: string; number: number; name: string | null; startsAt: string | null; state: string }[];
  _count: { items: number };
}

export function EosSalesPage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const { data, isLoading } = useQuery<{ sales: SaleRow[] }>({
    queryKey: ["eos-sales"],
    queryFn: async () => (await fetch("/api/eos-sales")).json(),
  });

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const r = await fetch("/api/eos-sales", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      // Fill the list straight away: it is the first thing anyone needs.
      toast.message("Sale created — building the list from store stock and SALE tags (about a minute)…");
      const rr = await fetch(`/api/eos-sales/${j.sale.id}/refresh`, { method: "POST" });
      const jr = await rr.json();
      if (!rr.ok) toast.error(`List not built: ${jr.error}. Use "Refresh list" on the sale.`);
      else toast.success(`${jr.added} products on the list`);
      router.push(`/catalog/eos-sales/${j.sale.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-6 pb-12">
      <PageHeader eyebrow="Catalog" title="End-of-season sales" />
      <div className="flex flex-col gap-6 px-8">
        <Panel title="New sale" description="Every product with stock in a store, plus products with a SALE tag. Vintage, samples and imperfects are never on it.">
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="eos-name">Name</Label>
              <Input id="eos-name" className="w-72" placeholder="Winter sale FW26" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
            </div>
            <Button onClick={create} disabled={busy || !name.trim()}>{busy ? "Building list…" : "Create sale"}</Button>
          </div>
        </Panel>
        <Panel title="Sales" flush>
          <div role="table" className="text-body">
            <div role="row" className={`${gridHead} flex px-5 py-2`}>
              <div className="flex-1">Name</div>
              <div className="w-28">State</div>
              <div className="w-24 text-right">Products</div>
              <div className="w-72 pl-6">Rounds</div>
              <div className="w-40">Ends</div>
            </div>
            {isLoading && <div className="px-5 py-4 text-muted-foreground">Loading…</div>}
            {data?.sales.length === 0 && <div className="px-5 py-4 text-muted-foreground">No sales yet.</div>}
            {data?.sales.map((s) => (
              <Link key={s.id} href={`/catalog/eos-sales/${s.id}`} role="row" className={`${gridRow} flex items-center px-5 py-3`}>
                <div className="flex-1 truncate text-ink">{s.name}</div>
                <div className="w-28"><StatusBadge {...SALE_BADGE[s.state]} /></div>
                <div className="w-24 text-right tabular-nums">{s._count.items}</div>
                <div className="w-72 truncate pl-6 text-muted-foreground">
                  {s.rounds.map((r) => `${r.name ?? `R${r.number}`}${r.state === "LIVE" ? " (live)" : ""}`).join(" · ")}
                </div>
                <div className="w-40 text-muted-foreground">{s.endsAt ? fmtWhen(new Date(s.endsAt)) : "—"}</div>
              </Link>
            ))}
          </div>
        </Panel>
      </div>
    </div>
  );
}
