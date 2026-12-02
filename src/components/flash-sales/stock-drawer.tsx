"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Drawer } from "@/components/ui/drawer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { gridHead, gridNumeric, gridRow, gridRowSelected } from "@/components/ui/grid";
import { cn } from "@/lib/utils";
import type { StockCandidate } from "@/lib/flash-sales/stock";

interface StockResponse {
  season: string;
  seasons: string[];
  rows: StockCandidate[];
}

// The slide-in for picking what to put on sale: products live online AND in
// the stores, most stock first. Ticked rows are added to the sale as colourway
// SKUs (every size).
export function StockDrawer({
  open,
  onOpenChange,
  alreadySelected,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  alreadySelected: Set<string>;
  onAdd: (skus: string[]) => void;
}) {
  const [season, setSeason] = useState<string>("");
  const [filter, setFilter] = useState("");
  const [minStock, setMinStock] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const { data, isLoading, error } = useQuery<StockResponse>({
    queryKey: ["flash-stock", season],
    queryFn: async () => {
      const res = await fetch(`/api/flash-sales/stock${season ? `?season=${encodeURIComponent(season)}` : ""}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? res.statusText);
      return body;
    },
    enabled: open,
    staleTime: 5 * 60_000,
  });

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const min = Number(minStock) || 0;
    return (data?.rows ?? []).filter(
      (r) =>
        r.onHand >= min &&
        (!q ||
          r.title.toLowerCase().includes(q) ||
          r.brand.toLowerCase().includes(q) ||
          (r.category ?? "").toLowerCase().includes(q) ||
          r.colorwaySku.toLowerCase().includes(q))
    );
  }, [data, filter, minStock]);

  const toggle = (sku: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(sku)) n.delete(sku);
      else n.add(sku);
      return n;
    });

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title="High stock"
      description="Products live online and in the stores, most stock first"
      footer={
        <>
          <Button variant="ghost" onClick={() => setPicked(new Set())} disabled={!picked.size}>
            Clear
          </Button>
          <Button
            disabled={!picked.size}
            onClick={() => {
              onAdd([...picked]);
              setPicked(new Set());
              onOpenChange(false);
            }}
          >
            Add {picked.size || ""} to sale
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-body text-muted-foreground">
          Live on Shopify and linked in Sitoo, ranked by units on hand (warehouse + stores, from Loom).
        </p>
        <div className="flex flex-wrap gap-2">
          <select
            aria-label="Season"
            className="h-10 border border-line bg-paper px-3 text-body"
            value={season || data?.season || ""}
            onChange={(e) => setSeason(e.target.value)}
          >
            {(data?.seasons ?? [data?.season ?? ""]).filter(Boolean).map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <Input className="min-w-0 flex-1" placeholder="Filter: brand, category, name" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <Input className="w-24" inputMode="numeric" placeholder="Min stock" value={minStock} onChange={(e) => setMinStock(e.target.value)} />
        </div>

        {isLoading && <p className="text-body text-muted-foreground">Reading stock from Loom…</p>}
        {error && <p className="text-body">Could not read stock: {(error as Error).message}</p>}

        {data && (
          <div>
            <div className={cn(gridHead, "flex items-center gap-3 px-2 py-2")}>
              <span className="w-5" />
              <span className="flex-1">Product</span>
              <span className={cn(gridNumeric, "w-16")}>On hand</span>
              <span className={cn(gridNumeric, "w-20")}>Wh / St</span>
            </div>
            {rows.map((r) => {
              const inSale = alreadySelected.has(r.colorwaySku.toUpperCase());
              const sel = picked.has(r.colorwaySku);
              return (
                <label
                  key={r.colorwayId}
                  className={cn(gridRow, sel && gridRowSelected, "flex cursor-pointer items-center gap-3 px-2 py-2")}
                >
                  <Checkbox checked={sel || inSale} disabled={inSale} onCheckedChange={() => toggle(r.colorwaySku)} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-body">{r.title}</span>
                    <span className="truncate text-fine text-muted-foreground">
                      {r.brand}
                      {r.category ? ` · ${r.category}` : ""} · {r.colorwaySku}
                      {r.price ? ` · ${r.price.toLocaleString("nb-NO")} kr` : ""}
                      {inSale ? " · in this sale" : ""}
                    </span>
                  </span>
                  <span className={cn(gridNumeric, "w-16 text-body")}>{r.onHand}</span>
                  <span className={cn(gridNumeric, "w-20 text-fine text-muted-foreground")}>
                    {r.warehouse} / {r.stores}
                  </span>
                </label>
              );
            })}
            {!rows.length && <p className="py-4 text-body text-muted-foreground">Nothing matches.</p>}
          </div>
        )}
      </div>
    </Drawer>
  );
}
