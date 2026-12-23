"use client";

// The set-list: every product on an end-of-season sale, grouped by vendor, with
// a discount column per round. Admins and PMs edit it together — each cell
// saves on its own, and the list re-reads every 20 seconds, so two people on
// different products never overwrite each other.
//
// A round's cell shows its OWN value in ink, or the value carried from an
// earlier round in grey. Typing sets it; clearing it carries again.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight } from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Notice } from "@/components/ui/notice";
import { BulkBar } from "@/components/ui/bulk-bar";
import { MultiSelect } from "@/components/ui/multi-select";
import { StatusBadge } from "@/components/ui/status-badge";
import { Thumb } from "@/components/ui/product-cell";
import { gridHead, gridRow, gridRowSelected } from "@/components/ui/grid";
import { catalogImageSrc } from "@/lib/catalog-image";
import { cn } from "@/lib/utils";
import { SALES_WINDOWS, effectivePercent, eosSalePrice, sellThrough, weeklyRateAt, weeksToSellOut } from "@/lib/eos-sales/discounts";
import type { SaleDetail, SetListItem } from "@/lib/eos-sales/api";
import type { ItemSizes } from "@/lib/eos-sales/sizes";
import { ROUND_BADGE, SALE_BADGE, fmtWhen, kr, toLocalInput } from "./shared";

// Dates come over JSON as strings.
type Json<T> = T extends Date ? string : T extends (infer U)[] ? Json<U>[] : T extends object ? { [K in keyof T]: Json<T[K]> } : T;
type Detail = Json<SaleDetail>;
type Item = Json<SetListItem>;
type Round = Detail["sale"]["rounds"][number];

const SHOW = [
  ["all", "All on the list"],
  ["discounted", "Discounted (in the round)"],
  ["none", "No discount (in the round)"],
  ["changed", "Set in this round"],
  ["differs", "Suggestion differs (in the round)"],
  ["issues", "Push problems"],
  ["consider", "To consider"],
  ["pool", "Warehouse only — not added"],
  ["excluded", "Taken off"],
  ["stale", "No longer eligible"],
] as const;
type Show = (typeof SHOW)[number][0];

const ROW_H = 52;
const SIZES_HEAD = 34;
const SIZE_ROW = 30;
const HEAD_H = 40;
const COL = { check: 40, product: 320, season: 96, category: 120, stores: 64, whs: 64, sold: 72, st: 60, full: 84, round: 118, suggest: 132, weeks: 150, status: 200 };
const GENDERS = ["Men", "Women", "Unisex", "No gender"];

/** The group a product is listed under: its vendor, and Livid split by gender. */
const groupOf = (it: { brand: string; gender: string | null }) => (it.brand === "Livid" ? `Livid · ${it.gender ?? "No gender"}` : it.brand);

const fmtWeeks = (w: number) => (w === Infinity ? "no sales" : w === 0 ? "sold out" : w >= 100 ? "100+" : w < 10 ? w.toFixed(1) : String(Math.round(w)));
const fmtPct = (x: number | null) => (x == null ? "—" : `${Math.round(x * 100)}%`);

async function api(url: string, method: string, body?: unknown) {
  const r = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

export function EosSetList({ id }: { id: string }) {
  const qc = useQueryClient();
  const key = useMemo(() => ["eos-sale", id], [id]);
  const { data, isLoading, error } = useQuery<Detail>({
    queryKey: key,
    queryFn: async () => {
      const r = await fetch(`/api/eos-sales/${id}`);
      if (!r.ok) throw new Error((await r.json()).error);
      return r.json();
    },
    refetchInterval: 20_000,
  });
  const reload = useCallback(() => qc.invalidateQueries({ queryKey: key }), [qc, key]);

  // ---- filters -------------------------------------------------------------
  const [q, setQ] = useState("");
  const [seasons, setSeasons] = useState<string[]>([]);
  const [vendors, setVendors] = useState<string[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [genders, setGenders] = useState<string[]>([]);
  /** The cell being typed in, so the sell-out estimate moves before it is saved. */
  const [draft, setDraft] = useState<{ itemId: string; roundId: string; pct: number | null } | null>(null);
  const [show, setShow] = useState<Show>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** Vendor groups opened by hand. Closed by default; a search opens the groups it matches. */
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const searching = q.trim().length > 0;
  const isOpen = useCallback((group: string) => searching || expanded.has(group), [searching, expanded]);
  /** Products opened to show their sizes. */
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);

  const sale = data?.sale;
  const rounds = useMemo(() => sale?.rounds ?? [], [sale]);
  const editable = sale?.state === "DRAFT" || sale?.state === "ACTIVE";
  const openRounds = rounds.filter((r) => r.state !== "DONE");
  // The round bulk edits and the "in the round" filters refer to.
  const [roundId, setRoundId] = useState<string>("");
  useEffect(() => {
    if (!rounds.length) return;
    if (!rounds.some((r) => r.id === roundId && r.state !== "DONE")) {
      const pick = rounds.find((r) => r.state === "LIVE") ?? openRounds[0] ?? rounds[rounds.length - 1];
      setRoundId(pick.id);
    }
  }, [rounds, roundId, openRounds]);
  const round = rounds.find((r) => r.id === roundId);

  const options = useMemo(() => {
    const s = new Set<string>(), v = new Set<string>(), c = new Set<string>(), g = new Set<string>();
    for (const it of data?.items ?? []) {
      if (it.season) s.add(it.season);
      v.add(it.brand);
      g.add(groupOf(it));
      if (it.category) c.add(it.category);
    }
    return { seasons: [...s].sort().reverse(), vendors: [...v].sort((a, b) => a.localeCompare(b)), categories: [...c].sort(), groups: [...g] };
  }, [data]);

  const byId = useMemo(() => new Map((data?.items ?? []).map((i) => [i.id, i])), [data]);
  const pctIn = useCallback((it: Item, r: Round | undefined) => (r ? effectivePercent(rounds, it.d, r.number) : null), [rounds]);
  /** The model suggests something other than what the round has (set or carried). */
  const differs = useCallback((it: Item, r: Round) => {
    const sg = it.s[r.id];
    return !!sg && sg.p != null && sg.p !== (effectivePercent(rounds, it.d, r.number) ?? 0);
  }, [rounds]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.items ?? []).filter((it) => {
      const pool = it.reason === "warehouse" && it.excluded;
      if (show === "pool") { if (!pool) return false; }
      else if (show === "consider") { if (!it.consider) return false; }
      else if (show === "excluded") { if (!it.excluded || pool) return false; }
      else if (show === "stale") { if (!it.stale) return false; }
      else if (it.excluded) return false;
      if (seasons.length && !seasons.includes(it.season ?? "")) return false;
      if (vendors.length && !vendors.includes(it.brand)) return false;
      if (categories.length && !categories.includes(it.category ?? "")) return false;
      if (genders.length && !genders.includes(it.gender ?? "No gender")) return false;
      if (needle && !`${it.title} ${it.sku} ${it.brand}`.toLowerCase().includes(needle)) return false;
      const p = pctIn(it, round) ?? 0;
      if (show === "discounted" && !(p > 0)) return false;
      if (show === "none" && p > 0) return false;
      if (show === "changed" && (!round || it.d[round.id] == null)) return false;
      if (show === "differs" && (!round || !differs(it, round))) return false;
      if (show === "issues" && !(it.pushState === "FAILED" || it.pushState === "KEPT" || it.pushState === "RESTORE_FAILED" || (it.pushNote && it.pushState !== "APPLIED"))) return false;
      return true;
    });
  }, [data, q, seasons, vendors, categories, genders, show, round, pctIn, differs]);

  // ---- sell-out estimate ------------------------------------------------------
  const elasticity = sale?.elasticity ?? 2;
  const days = sale?.salesDays ?? 90;
  /** The discount in the editing round, counting a cell being typed in. */
  const pctInRound = useCallback((it: Item): number => {
    if (!round || it.excluded) return 0;
    if (draft && draft.itemId === it.id && draft.roundId === round.id) {
      if (draft.pct != null) return draft.pct;
      return round.number > 1 ? effectivePercent(rounds, it.d, round.number - 1) ?? 0 : 0;
    }
    return effectivePercent(rounds, it.d, round.number) ?? 0;
  }, [round, rounds, draft]);
  const kpi = useCallback((items: Item[]) => {
    let onHand = 0, sold = 0, rateNow = 0, rateRound = 0;
    for (const it of items) {
      const stock = it.storeStock + it.warehouseStock;
      const s28 = it.soldStores + it.soldOnline;
      onHand += stock;
      sold += s28;
      rateNow += weeklyRateAt(s28, it.currentPercent, it.currentPercent, elasticity, days);
      // A sale never raises a price: online stays at a deeper current markdown.
      rateRound += weeklyRateAt(s28, it.currentPercent, Math.max(pctInRound(it), it.currentPercent), elasticity, days);
    }
    return { onHand, sold, st: sellThrough(sold, onHand), now: weeksToSellOut(onHand, rateNow), atRound: weeksToSellOut(onHand, rateRound) };
  }, [elasticity, days, pctInRound]);
  const weeksLeft = sale?.endsAt ? Math.max(0, (new Date(sale.endsAt).getTime() - Date.now()) / (7 * 86_400_000)) : null;

  // Vendor groups (Livid by gender), flattened for the virtual list.
  type Row = { kind: "vendor"; vendor: string; items: Item[] } | { kind: "item"; item: Item } | { kind: "sizes"; item: Item };
  const rows = useMemo(() => {
    const groups = new Map<string, Item[]>();
    for (const it of filtered) groups.set(groupOf(it), [...(groups.get(groupOf(it)) ?? []), it]);
    const out: Row[] = [];
    for (const [vendor, items] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
      out.push({ kind: "vendor", vendor, items });
      if (isOpen(vendor))
        for (const item of items) {
          out.push({ kind: "item", item });
          if (open.has(item.id)) out.push({ kind: "sizes", item });
        }
    }
    return out;
  }, [filtered, isOpen, open]);

  const scrollRef = useRef<HTMLDivElement>(null);
  // Sticky group headers: the header of the group at the top stays pinned under
  // the column header while its products scroll past (TanStack's sticky pattern).
  const headerIdx = useMemo(() => rows.flatMap((r, i) => (r.kind === "vendor" ? [i] : [])), [rows]);
  const activeSticky = useRef(0);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => {
      const r = rows[i];
      if (!r) return ROW_H;
      if (r.kind === "vendor") return HEAD_H;
      if (r.kind === "sizes") return SIZES_HEAD + Math.max(r.item.sizes, 1) * SIZE_ROW + 16;
      return ROW_H;
    },
    getItemKey: (i) => {
      const r = rows[i];
      return !r ? i : r.kind === "vendor" ? `v-${r.vendor}` : `${r.kind}-${r.item.id}`;
    },
    overscan: 12,
    rangeExtractor: useCallback((range: Range) => {
      activeSticky.current = [...headerIdx].reverse().find((i) => range.startIndex >= i) ?? 0;
      return [...new Set([activeSticky.current, ...defaultRangeExtractor(range)])].sort((a, b) => a - b);
    }, [headerIdx]),
  });
  useEffect(() => { virtualizer.measure(); }, [rows, virtualizer]);

  const width = COL.check + COL.product + COL.season + COL.category + COL.stores + COL.whs + COL.sold + COL.st + COL.full + rounds.length * COL.round + COL.suggest + COL.weeks + COL.status;

  // ---- writes ----------------------------------------------------------------
  /** Set (or clear, with null) a round's discount for items — optimistic, then re-read. */
  const setDiscount = useCallback(async (rid: string, itemIds: string[], pct: number | null) => {
    if (!itemIds.length) return;
    qc.setQueryData<Detail>(key, (old) => old && {
      ...old,
      items: old.items.map((it) => {
        if (!itemIds.includes(it.id)) return it;
        const d = { ...it.d };
        if (pct == null) delete d[rid]; else d[rid] = pct;
        return { ...it, d };
      }),
    });
    try {
      await api(`/api/eos-sales/${id}/discounts`, "POST", { roundId: rid, itemIds, percentOff: pct });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
    reload();
  }, [id, key, qc, reload]);

  const run = async (label: string, fn: () => Promise<unknown>, ok?: (r: never) => string) => {
    setBusy(label);
    try {
      const r = await fn();
      if (ok) toast.success(ok(r as never));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
      reload();
    }
  };

  /** After an action on marked products the marks are cleared. */
  const clearMarks = () => setSelected(new Set());
  const setConsider = (ids: string[], consider: boolean) => {
    // Shown at once; the server confirms with the next read.
    qc.setQueryData<Detail>(key, (old) => old && { ...old, items: old.items.map((it) => (ids.includes(it.id) ? { ...it, consider } : it)) });
    return run("consider", () => api(`/api/eos-sales/${id}/items`, "PATCH", { itemIds: ids, consider }), () =>
      consider ? `${ids.length} product(s) added to "To consider"` : `${ids.length} product(s) removed from "To consider"`);
  };
  /** Use the model's suggestion as the round's discount, in this person's name. */
  const acceptSuggestions = (rid: string, ids: string[]) =>
    run("accept", () => api(`/api/eos-sales/${id}/rounds/${rid}/suggestions`, "POST", { itemIds: ids }), (r: { accepted: number; skipped: number }) =>
      `${r.accepted} suggestion(s) used${r.skipped ? `, ${r.skipped} without one skipped` : ""}`);
  const setExcluded = (ids: string[], excluded: boolean) =>
    run("exclude", () => api(`/api/eos-sales/${id}/items`, "PATCH", { itemIds: ids, excluded }), () => `${ids.length} product(s) ${excluded ? "taken off" : "put back"}`);

  // ---- render ----------------------------------------------------------------
  if (isLoading) return <div className="p-8 text-muted-foreground">Loading…</div>;
  if (error || !data || !sale) return <div className="p-8">{error instanceof Error ? error.message : "Not found"}</div>;

  const allIds = filtered.map((i) => i.id);
  const allSelected = allIds.length > 0 && allIds.every((x) => selected.has(x));
  const toggle = (ids: string[], on: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      for (const x of ids) {
        if (on) n.add(x);
        else n.delete(x);
      }
      return n;
    });
  const live = rounds.find((r) => r.state === "LIVE");
  const counts = {
    total: data.items.filter((i) => !i.excluded).length,
    discounted: data.items.filter((i) => !i.excluded && (pctIn(i, round) ?? 0) > 0).length,
    /** Warehouse-only products offered but not added. */
    pool: data.items.filter((i) => i.reason === "warehouse" && i.excluded).length,
    consider: data.items.filter((i) => i.consider).length,
    /** Products where the suggestion for the editing round differs from what it has. */
    differs: round ? data.items.filter((i) => !i.excluded && differs(i, round)).length : 0,
    tagged: data.items.filter((i) => i.tagged).length,
  };
  const downloadWarehouse = async () => {
    setBusy("warehouse");
    try {
      const r = await fetch(`/api/eos-sales/${id}/export/warehouse${round ? `?round=${round.number}` : ""}`);
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
      const name = /filename="([^"]+)"/.exec(r.headers.get("content-disposition") ?? "")?.[1] ?? "warehouse-only.xlsx";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await r.blob());
      a.download = name;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  /** Dry run first, then the real thing after a confirm. Prices never move here. */
  const pushTagsNow = async (mode: "sync" | "remove") => {
    try {
      setBusy("tags");
      const plan = await api(`/api/eos-sales/${id}`, "POST", { action: "tags", mode, dryRun: true });
      const tagList = sale.tagsAdd.join(", ");
      const text = mode === "remove"
        ? `Take ${tagList} (and the SALE_FOOTWEAR / SALE_AC tags it added) off ${plan.toUntag} product(s) online? Only tags this sale added are removed; products whose sale price is live keep theirs.`
        : `Put ${tagList} on ${plan.toTag} product(s) online (discounted in round ${plan.upcoming ?? "—"} or the live round)` +
          `${plan.toUntag ? ` and take it off ${plan.toUntag} that no longer qualify` : ""}? Prices do not change.` +
          `\n\nBy category, ${plan.footwear} also get SALE_FOOTWEAR and ${plan.accessories} get SALE_AC.` +
          (sale.tagsAdd.some((t: string) => /sale/i.test(t) && !/presale/i.test(t))
            ? `\n\nNote: a tag containing "sale" makes the hourly colour-options job (same_product) treat these as sale products right away: they drop out of the colour options shown on full-price siblings, while still at full price.`
            : "");
      if (!plan.toTag && !plan.toUntag) { toast.message("Nothing to tag or untag"); return; }
      if (!window.confirm(text)) return;
      const r = await api(`/api/eos-sales/${id}`, "POST", { action: "tags", mode });
      const msg = `${r.added} tagged, ${r.already} already had them, ${r.removed} untagged${r.done ? "" : " — press again to continue"}`;
      if (r.errors.length) toast.error(`${msg}; ${r.errors.length} failed: ${r.errors.slice(0, 2).join(" | ")}`);
      else toast.success(msg);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
      reload();
    }
  };

  return (
    <div className="flex flex-col gap-6 pb-12">
      <PageHeader
        eyebrow={<Link href="/catalog/eos-sales" className="hover:underline">End-of-season sales</Link>}
        title={sale.name}
        meta={<StatusBadge {...SALE_BADGE[sale.state]} />}
        actions={
          <>
            {editable && (
              <Button variant="outline" disabled={!!busy} onClick={() => run("refresh", () => api(`/api/eos-sales/${id}/refresh`, "POST"), (r: { added: number; stale: number }) => `${r.added} added, ${r.stale} no longer eligible`)}>
                {busy === "refresh" ? "Refreshing…" : "Refresh list"}
              </Button>
            )}
            <Button variant="outline" onClick={() => window.open(`/print/eos-sales/${id}${round ? `?round=${round.number}` : ""}`, "_blank")}
              title="A printable sheet per round for the shop managers: picture, discount, full and sale price, sizes in stock. Pick a store, then Save as PDF.">
              Store sheets (PDF)
            </Button>
            <Button variant="outline" disabled={!!busy} onClick={downloadWarehouse}
              title="Excel: products discounted in this round with no stock in any store, only in the warehouse, per size, to send to the stores.">
              {busy === "warehouse" ? "Building…" : "Warehouse → stores (Excel)"}
            </Button>
            {(sale.state === "DRAFT" || sale.state === "ACTIVE") && sale.channels.includes("SHOPIFY") && sale.tagsAdd.length > 0 && (
              <Button variant="outline" disabled={!!busy} onClick={() => pushTagsNow("sync")}
                title="Put the sale's online tags on every product discounted in the live or next round, before prices change, so the webshop can be merchandised. Prices are not touched.">
                {busy === "tags" ? "Tagging…" : `Push tags${counts.tagged ? ` (${counts.tagged} tagged)` : ""}`}
              </Button>
            )}
            {counts.tagged > 0 && (sale.state === "DRAFT" || sale.state === "ACTIVE") && (
              <Button variant="ghost" disabled={!!busy} onClick={() => pushTagsNow("remove")} title="Take this sale's tags off again (not from products whose sale price is live)">
                Remove tags
              </Button>
            )}
            {sale.state === "ACTIVE" && (
              <Button disabled={!!busy || !live} onClick={() => run("push", () => api(`/api/eos-sales/${id}`, "POST", { action: "push" }), (r: { result: string }) => `Push: ${r.result}`)}>
                {busy === "push" ? "Pushing…" : `Push changes${data.pending ? ` (${data.pending})` : ""}`}
              </Button>
            )}
          </>
        }
      />
      <div className="flex flex-col gap-6 px-8">
        {sale.lastResult && <Notice title="Last run" >{sale.lastResult}</Notice>}
        {sale.sitooResult && <Notice title="Stores">{sale.sitooResult}</Notice>}
        {sale.state === "ACTIVE" && live && data.pending > 0 && (
          <Notice title={`${data.pending} product(s) not yet at the live round's price`}>
            Edits to the live round are pushed when you press Push changes (or with the next round). The cron picks up round starts within five minutes.
          </Notice>
        )}

        {round?.suggestedAt && (
          <Notice title={`Suggested discounts for ${round.name ?? `round ${round.number}`} · ${fmtWhen(new Date(round.suggestedAt))}`}>
            {round.suggestNote ? `${round.suggestNote} ` : ""}Advice only: nothing is set until someone uses a suggestion, and each one deserves a critical look first.
          </Notice>
        )}
        <SettingsPanel key={`${sale.endsAt}|${sale.tagsAdd.join(",")}|${sale.elasticity}`} detail={data} editable={editable} onChanged={reload} />
        <RoundsPanel detail={data} editable={editable} onChanged={reload} />

        <Panel flush title={`Set-list · ${counts.discounted} of ${counts.total} discounted in ${round?.name ?? "—"}`}
          description={(() => {
            const k = kpi(filtered);
            return `Shown: ${k.onHand.toLocaleString("nb-NO")} units, sell-through ${fmtPct(k.st)} (${days} days) · weeks to sell out ${fmtWeeks(k.now)} now → ${fmtWeeks(k.atRound)} at ${round?.name ?? "the round"}'s discounts` +
              (weeksLeft != null ? ` · ${weeksLeft.toFixed(1)} weeks left in the sale` : "") + ` · elasticity ${elasticity}`;
          })()}
          actions={
            <div className="flex items-center gap-2">
              {counts.differs > 0 && show !== "differs" && (
                <Button variant="ghost" size="sm" onClick={() => setShow("differs")}>{counts.differs} differ from suggested</Button>
              )}
              {counts.consider > 0 && show !== "consider" && (
                <Button variant="ghost" size="sm" onClick={() => setShow("consider")}>{counts.consider} to consider</Button>
              )}
              {counts.pool > 0 && show !== "pool" && (
                <Button variant="ghost" size="sm" onClick={() => setShow("pool")} title="Products with stock only in the warehouse and no SALE tag. Not on the sale until someone adds them.">
                  {counts.pool} warehouse-only to review
                </Button>
              )}
              {editable && <AddBySku saleId={id} onDone={reload} />}
            </div>
          }>
          <div className="flex flex-wrap items-end gap-3 border-b border-line px-5 py-3">
            <Input className="w-56" placeholder="Search name, SKU, vendor" value={q} onChange={(e) => setQ(e.target.value)} />
            <MultiSelect className="w-36" placeholder="Season" options={options.seasons} selected={seasons} onChange={setSeasons} />
            <MultiSelect className="w-44" placeholder="Vendor" options={options.vendors} selected={vendors} onChange={setVendors} />
            <MultiSelect className="w-40" placeholder="Category" options={options.categories} selected={categories} onChange={setCategories} />
            <MultiSelect className="w-36" placeholder="Gender" options={GENDERS} selected={genders} onChange={setGenders} />
            <select aria-label="Show" className="h-10 border border-line bg-paper px-3 text-body" value={show} onChange={(e) => setShow(e.target.value as Show)}>
              {SHOW.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <div className="flex flex-col gap-1">
              <Label className="text-meta uppercase text-muted-foreground">Editing round</Label>
              <select aria-label="Round" className="h-10 border border-line bg-paper px-3 text-body" value={roundId} onChange={(e) => setRoundId(e.target.value)}>
                {rounds.map((r) => <option key={r.id} value={r.id} disabled={r.state === "DONE"}>{r.name ?? `Round ${r.number}`}{r.state === "LIVE" ? " (live)" : r.state === "DONE" ? " (done)" : ""}</option>)}
              </select>
            </div>
            <SalesWindow days={days} disabled={!editable || busy === "window"} onChange={(d) =>
              run("window", () => api(`/api/eos-sales/${id}`, "PATCH", { salesDays: d }), () => `Sales re-counted over ${d} days`)} />
            <div className="ml-auto flex gap-2">
              <Button variant="ghost" size="sm" onClick={() => setExpanded(new Set())}>Collapse all</Button>
              <Button variant="ghost" size="sm" onClick={() => setExpanded(new Set(options.groups))}>Expand all</Button>
            </div>
          </div>

          {selected.size > 0 && editable && (
            <BulkBar count={selected.size} onClear={() => setSelected(new Set())}>
              <BulkDiscount label={round?.name ?? "round"} disabled={!round || round.state === "DONE"} onApply={(p) => { if (round) { setDiscount(round.id, [...selected], p); clearMarks(); } }} />
              {round && round.state !== "DONE" && [...selected].some((x) => byId.get(x)?.s[round.id]?.p != null) && (
                <Button variant="inverse" size="sm" onClick={() => { acceptSuggestions(round.id, [...selected]); clearMarks(); }}>Use suggestions</Button>
              )}
              <Button variant="inverse" size="sm" onClick={() => { setExcluded([...selected], true); clearMarks(); }}>Take off sale</Button>
              <Button variant="inverse" size="sm" onClick={() => { setExcluded([...selected], false); clearMarks(); }}>{show === "pool" ? "Add to sale" : "Put back"}</Button>
              {[...selected].some((x) => !byId.get(x)?.consider) && (
                <Button variant="inverse" size="sm" onClick={() => { setConsider([...selected], true); clearMarks(); }}>To consider</Button>
              )}
              {[...selected].some((x) => byId.get(x)?.consider) && (
                <Button variant="inverse" size="sm" onClick={() => { setConsider([...selected], false); clearMarks(); }}>Remove from consider</Button>
              )}
            </BulkBar>
          )}

          <div ref={scrollRef} className="relative h-[70vh] overflow-auto text-body">
            <div style={{ width, minWidth: "100%" }}>
              <div role="row" className={cn(gridHead, "flex items-center")} style={{ height: HEAD_H + 8 }}>
                <div style={{ width: COL.check }} className="flex justify-center">
                  <Checkbox checked={allSelected ? true : selected.size ? "indeterminate" : false} onCheckedChange={(v) => toggle(allIds, v === true)} aria-label="Select all shown" />
                </div>
                <div style={{ width: COL.product }}>Product</div>
                <div style={{ width: COL.season }}>Season</div>
                <div style={{ width: COL.category }}>Category</div>
                <div style={{ width: COL.stores }} className="text-right" title="On hand in the stores (Loom)">Stores</div>
                <div style={{ width: COL.whs }} className="text-right" title="On hand in the central warehouse (Loom)">Whs</div>
                <div style={{ width: COL.sold }} className="text-right" title={`Units sold, last ${days} days: stores / online`}>Sold {days}d</div>
                <div style={{ width: COL.st }} className="text-right" title={`Sell-through, last ${days} days: sold ÷ (sold + on hand)`}>ST</div>
                <div style={{ width: COL.full }} className="pr-3 text-right">Full</div>
                {rounds.map((r) => (
                  <div key={r.id} style={{ width: COL.round }} className={cn("px-2 leading-tight", r.id === roundId && "bg-hover")}>
                    <div className="truncate">{r.name ?? `R${r.number}`}</div>
                    <div className="normal-case text-[11px] text-subtle" title={r.storesStartsAt ? `Online ${r.startsAt ? fmtWhen(new Date(r.startsAt)) : "—"} · stores ${fmtWhen(new Date(r.storesStartsAt))}` : undefined}>
                      {r.state === "LIVE" ? liveWhere(r, sale).toLowerCase() : r.startsAt ? `${fmtWhen(new Date(r.startsAt))}${r.storesStartsAt ? " +stores" : ""}` : r.state.toLowerCase()}
                    </div>
                  </div>
                ))}
                <div style={{ width: COL.suggest }} className="px-2 leading-tight" title="The pricing model's suggestion for the editing round: advice only. Click one to use it.">
                  <div>Suggested</div>
                  <div className="normal-case text-[11px] text-subtle">{round ? (round.suggestedAt ? round.name ?? `R${round.number}` : "none yet") : "—"}</div>
                </div>
                <div style={{ width: COL.weeks }} className="pr-3 text-right leading-tight" title={`Weeks to sell what is on hand, at the last ${days} days' pace. Discounts scale sales by ((1 − new) / (1 − current))^−${elasticity}.`}>
                  <div className="whitespace-nowrap">Weeks to sell out</div>
                  <div className="normal-case text-[11px] text-subtle">now → {round?.name ?? "round"}</div>
                </div>
                <div style={{ width: COL.status }} className="pl-3">In the shops</div>
              </div>
              <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
                {virtualizer.getVirtualItems().map((v) => {
                  const row = rows[v.index];
                  const style: React.CSSProperties = { position: "absolute", top: 0, left: 0, width: "100%", height: v.size, transform: `translateY(${v.start}px)` };
                  if (row.kind === "vendor") {
                    const sticky = activeSticky.current === v.index;
                    const k = kpi(row.items);
                    const headStyle: React.CSSProperties = sticky ? { position: "sticky", top: HEAD_H + 8, zIndex: 5, width: "100%", height: v.size } : style;
                    const ids = row.items.map((i) => i.id);
                    const isCollapsed = !isOpen(row.vendor);
                    const sel = ids.every((x) => selected.has(x));
                    const sum = (f: (i: Item) => number) => row.items.reduce((n, i) => n + f(i), 0);
                    const late = weeksLeft != null && k.atRound > weeksLeft;
                    return (
                      <div key={`v-${row.vendor}`} style={headStyle} className={cn("flex items-center border-b border-ink/40 bg-paper tabular-nums", sticky && "shadow-[0_1px_0_0_var(--color-ink)]")}>
                        <div style={{ width: COL.check }} className="flex justify-center">
                          <Checkbox checked={sel ? true : ids.some((x) => selected.has(x)) ? "indeterminate" : false} onCheckedChange={(c) => toggle(ids, c === true)} aria-label={`Select ${row.vendor}`} />
                        </div>
                        {/* Each figure under its column heading, like a product row. */}
                        <button type="button" style={{ width: COL.product + COL.season + COL.category }} className="flex min-w-0 items-baseline gap-2 pr-3 text-left"
                          onClick={() => setExpanded((s) => { const n = new Set(s); if (n.has(row.vendor)) n.delete(row.vendor); else n.add(row.vendor); return n; })}>
                          {isCollapsed ? <ChevronRight className="size-4 shrink-0 self-center" /> : <ChevronDown className="size-4 shrink-0 self-center" />}
                          <span className="truncate font-display uppercase">{row.vendor}</span>
                          <span className="shrink-0 text-meta text-subtle">{row.items.length}</span>
                        </button>
                        <div style={{ width: COL.stores }} className="text-right">{sum((i) => i.storeStock)}</div>
                        <div style={{ width: COL.whs }} className="text-right text-muted-foreground">{sum((i) => i.warehouseStock)}</div>
                        <div style={{ width: COL.sold }} className="text-right text-muted-foreground">{sum((i) => i.soldStores)}/{sum((i) => i.soldOnline)}</div>
                        <div style={{ width: COL.st }} className="text-right text-muted-foreground">{fmtPct(k.st)}</div>
                        <div style={{ width: COL.full }} />
                        {rounds.map((r) => (
                          <div key={r.id} style={{ width: COL.round }} className={cn("px-2", r.id === roundId && "bg-hover/60")}>
                            {editable && r.id === roundId && r.state !== "DONE" && (
                              <VendorPercent label={`${row.vendor} in ${r.name ?? `round ${r.number}`}`}
                                common={(() => {
                                  const ps = new Set(row.items.map((i) => effectivePercent(rounds, i.d, r.number) ?? 0));
                                  return ps.size === 1 ? [...ps][0] : null;
                                })()}
                                onApply={(p) => setDiscount(r.id, ids, p)} />
                            )}
                          </div>
                        ))}
                        <div style={{ width: COL.suggest }} className="px-2 text-meta text-muted-foreground">
                          {(() => {
                            const n = round ? row.items.filter((i) => differs(i, round)).length : 0;
                            return n ? `${n} differ` : "";
                          })()}
                        </div>
                        <div style={{ width: COL.weeks }} className="pr-3 text-right" title={late ? "Will not sell out before the sale ends at this pace" : undefined}>
                          {k.now === k.atRound ? (
                            <span className={cn(late ? "font-medium text-ink underline decoration-dotted underline-offset-2" : "text-muted-foreground")}>{fmtWeeks(k.now)}</span>
                          ) : (
                            <>
                              <span className="text-meta text-muted-foreground">{fmtWeeks(k.now)} → </span>
                              <span className={cn("font-medium text-ink", late && "underline decoration-dotted underline-offset-2")}>{fmtWeeks(k.atRound)}</span>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  }
                  if (row.kind === "sizes") {
                    return (
                      <div key={`s-${row.item.id}`} data-index={v.index} ref={virtualizer.measureElement}
                        style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${v.start}px)` }}
                        className="border-b border-line bg-hover/40">
                        <SizesCurtain saleId={id} item={row.item} rounds={rounds} rounding={sale.rounding} days={days} />
                      </div>
                    );
                  }
                  const it = row.item;
                  const isSel = selected.has(it.id);
                  return (
                    <div key={it.id} style={style} role="row" className={cn(gridRow, "flex items-center", isSel && gridRowSelected, (it.excluded || it.stale) && "opacity-60")}>
                      <div style={{ width: COL.check }} className="flex justify-center">
                        <Checkbox checked={isSel} onCheckedChange={(c) => toggle([it.id], c === true)} aria-label={`Select ${it.title}`} />
                      </div>
                      <button type="button" style={{ width: COL.product }} className="flex min-w-0 items-center gap-2 pr-3 text-left"
                        aria-expanded={open.has(it.id)} title="Show sizes"
                        onClick={() => setOpen((o) => { const n = new Set(o); if (n.has(it.id)) n.delete(it.id); else n.add(it.id); return n; })}>
                        {open.has(it.id) ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
                        <Thumb src={catalogImageSrc(it.imageRef)} alt={it.title} />
                        <div className="min-w-0">
                          <div className="truncate text-ink underline-offset-2 hover:underline" title={it.title}>{it.title}</div>
                          <div className="truncate text-meta uppercase tabular-nums text-muted-foreground">
                            {it.sku}
                            {it.reason !== "stores" && <span className="ml-2 normal-case">· {it.reason === "sale-tag" ? "SALE tag" : it.reason === "warehouse" ? (it.excluded ? "warehouse only — not added" : "warehouse only") : "added by hand"}</span>}
                            {it.stale && <span className="ml-2 normal-case">· no longer eligible</span>}
                            {it.consider && <span className="ml-2 normal-case text-ink">· to consider</span>}
                            {!it.online && <span className="ml-2 normal-case">· stores only</span>}
                          </div>
                        </div>
                      </button>
                      <div style={{ width: COL.season }} className="truncate text-muted-foreground">{it.season ?? "—"}</div>
                      <div style={{ width: COL.category }} className="truncate text-muted-foreground">{it.category ?? "—"}</div>
                      <div style={{ width: COL.stores }} className="text-right tabular-nums">{it.storeStock}</div>
                      <div style={{ width: COL.whs }} className="text-right tabular-nums text-muted-foreground">{it.warehouseStock}</div>
                      <div style={{ width: COL.sold }} className="text-right tabular-nums text-muted-foreground">{it.soldStores}/{it.soldOnline}</div>
                      <div style={{ width: COL.st }} className="text-right tabular-nums text-muted-foreground">{fmtPct(sellThrough(it.soldStores + it.soldOnline, it.storeStock + it.warehouseStock))}</div>
                      <div style={{ width: COL.full }} className="pr-3 text-right tabular-nums" title={it.currentPercent ? `Already ${it.currentPercent}% off online` : undefined}>{it.currentPercent ? <span className="mr-1 text-meta text-subtle">−{it.currentPercent}%</span> : null}{it.fullPrice == null ? <span title="No Origio MSRP — cannot be discounted">—</span> : kr(it.fullPrice)}</div>
                      {rounds.map((r) => (
                        <div key={r.id} style={{ width: COL.round }} className={cn("px-2", r.id === roundId && "bg-hover/60")}>
                          <PercentCell
                            own={it.d[r.id]}
                            carried={r.number > 1 ? effectivePercent(rounds, it.d, r.number - 1) : null}
                            price={it.fullPrice}
                            rounding={sale.rounding}
                            who={it.by[r.id]}
                            disabled={!editable || r.state === "DONE" || it.fullPrice == null}
                            onCommit={(p) => { setDraft(null); setDiscount(r.id, [it.id], p); }}
                            onDraft={(p) => setDraft(p === undefined ? null : { itemId: it.id, roundId: r.id, pct: p })}
                          />
                        </div>
                      ))}
                      <div style={{ width: COL.suggest }} className="px-2">
                        {round && (
                          <SuggestCell sug={it.s[round.id]} current={effectivePercent(rounds, it.d, round.number) ?? 0}
                            disabled={!editable || round.state === "DONE" || it.excluded || it.fullPrice == null}
                            onUse={() => acceptSuggestions(round.id, [it.id])} />
                        )}
                      </div>
                      {(() => {
                        const k = kpi([it]);
                        const late = weeksLeft != null && k.atRound > weeksLeft;
                        return (
                          <div style={{ width: COL.weeks }} className="pr-3 text-right tabular-nums" title={late ? "Will not sell out before the sale ends at this pace" : undefined}>
                            <span className="text-meta text-muted-foreground">{fmtWeeks(k.now)} → </span>
                            <span className={cn(late ? "font-medium text-ink underline decoration-dotted underline-offset-2" : "text-ink")}>{fmtWeeks(k.atRound)}</span>
                          </div>
                        );
                      })()}
                      <div style={{ width: COL.status }} className="truncate pl-3 text-meta text-muted-foreground" title={it.pushNote ?? undefined}>
                        {it.appliedPercent == null ? "—" : `${it.appliedPercent ? `${it.appliedPercent}% ` : "full "}${it.pushState ? it.pushState.toLowerCase() : ""}`}
                        {it.pushNote ? ` · ${it.pushNote}` : ""}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </Panel>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Cells and bars
// ---------------------------------------------------------------------------

function PercentCell({ own, carried, price, rounding, who, disabled, onCommit, onDraft }: {
  own: number | undefined;
  carried: number | null;
  price: number | null;
  rounding: number;
  who?: string;
  disabled: boolean;
  onCommit: (p: number | null) => void;
  /** While typing: the value as it stands (null = empty → carried), undefined = stopped. */
  onDraft?: (p: number | null | undefined) => void;
}) {
  const [text, setText] = useState(own == null ? "" : String(own));
  const [focused, setFocused] = useState(false);
  // Someone else's edit lands while this cell is not being typed in.
  const [seen, setSeen] = useState(own);
  if (!focused && seen !== own) {
    setSeen(own);
    setText(own == null ? "" : String(own));
  }
  const effective = own ?? carried;
  const commit = () => {
    setFocused(false);
    onDraft?.(undefined);
    const t = text.trim().replace("%", "");
    if (t === "") { if (own != null) onCommit(null); return; }
    const n = Number(t);
    if (!Number.isInteger(n) || n < 0 || n > 90) { toast.error("Whole number from 0 to 90"); setText(own == null ? "" : String(own)); return; }
    if (n !== own) onCommit(n);
  };
  const [whoName, whenIso] = (who ?? "").split(" · ");
  return (
    <div className="flex items-center gap-1.5" title={who ? `Set by ${whoName}, ${whenIso ? fmtWhen(new Date(whenIso)) : ""}` : carried != null ? `Carried from an earlier round` : undefined}>
      <div className="relative">
        <input
          inputMode="numeric"
          disabled={disabled}
          value={text}
          placeholder={carried != null ? String(carried) : ""}
          onFocus={() => setFocused(true)}
          onChange={(e) => {
            setText(e.target.value);
            const t = e.target.value.trim().replace("%", "");
            const n = Number(t);
            if (t === "") onDraft?.(null);
            else if (Number.isInteger(n) && n >= 0 && n <= 90) onDraft?.(n);
          }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") { setText(own == null ? "" : String(own)); setFocused(false); (e.target as HTMLInputElement).blur(); }
          }}
          className={cn(
            "h-8 w-12 border border-line bg-paper pr-4 text-right tabular-nums placeholder:text-subtle focus:border-ink focus:outline-none disabled:opacity-50",
            own != null && "border-ink"
          )}
        />
        <span className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 text-[11px] text-subtle">%</span>
      </div>
      <span className={cn("text-meta tabular-nums", effective ? "text-ink" : "text-subtle")}>
        {price != null && effective ? kr(eosSalePrice(price, effective, rounding)) : ""}
      </span>
    </div>
  );
}

/**
 * The model's suggestion for the editing round. Ink outline when it differs
 * from what the round has; a click uses it (writes the round's discount in the
 * clicker's name). The reason is in the tooltip.
 */
function SuggestCell({ sug, current, disabled, onUse }: { sug: { p: number | null; why: string } | undefined; current: number; disabled: boolean; onUse: () => void }) {
  if (!sug) return <span className="text-meta text-subtle">—</span>;
  const { p, why } = sug;
  if (p == null) return <span className="text-meta text-subtle" title={why}>none</span>;
  const same = p === current;
  return (
    <div className="flex items-center gap-1.5" title={why}>
      <button type="button" disabled={disabled || same} onClick={onUse}
        className={cn("h-8 min-w-12 border px-2 text-right tabular-nums disabled:cursor-default",
          same ? "border-line text-subtle" : "border-ink text-ink hover:bg-ink hover:text-paper", disabled && !same && "opacity-50")}
        aria-label={same ? `Suggested ${p}%, already set` : `Use suggested ${p}%`}>
        {p}%
      </button>
      <span className="text-meta text-subtle">{same ? "✓" : current > p ? "↑ shallower" : "↓ deeper"}</span>
    </div>
  );
}

function BulkDiscount({ label, onApply, disabled, compact }: { label: string; onApply: (p: number | null) => void; disabled?: boolean; compact?: boolean }) {
  const [v, setV] = useState("");
  const apply = () => {
    const n = Number(v);
    if (v.trim() === "" || !Number.isInteger(n) || n < 0 || n > 90) { toast.error("Whole number from 0 to 90"); return; }
    onApply(n);
    setV("");
  };
  return (
    <div className="flex items-center gap-1.5">
      <input
        aria-label={`Percent off for ${label}`}
        inputMode="numeric"
        disabled={disabled}
        placeholder="%"
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && apply()}
        className={cn("h-8 w-14 border px-2 text-right tabular-nums focus:outline-none", compact ? "border-line bg-paper text-ink" : "border-offwhite bg-transparent text-offwhite placeholder:text-offwhite/60")}
      />
      <Button size="sm" variant={compact ? "outline" : "inverse"} disabled={disabled} onClick={apply} title={`Set for ${label}`}>
        {compact ? "Set all" : `Set in ${label}`}
      </Button>
      {!compact && (
        <Button size="sm" variant="inverse" disabled={disabled} onClick={() => onApply(null)} title="Clear this round's value; the earlier round's carries">
          Carry previous
        </Button>
      )}
    </div>
  );
}

function AddBySku({ saleId, onDone }: { saleId: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  if (!open) return <Button variant="outline" size="sm" onClick={() => setOpen(true)}>Add by SKU</Button>;
  const add = async () => {
    setBusy(true);
    try {
      const r = await api(`/api/eos-sales/${saleId}/items`, "POST", { skus: text });
      toast.success(`${r.added} added${r.alreadyOn ? `, ${r.alreadyOn} already on the list` : ""}`);
      if (r.refused?.length) toast.warning(r.refused.slice(0, 8).join("\n"));
      setText("");
      setOpen(false);
      onDone();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-2">
      <Input className="w-80" placeholder="Colourway or size SKUs, comma or space separated" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
      <Button size="sm" disabled={busy || !text.trim()} onClick={add}>{busy ? "Adding…" : "Add"}</Button>
      <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Settings and rounds
// ---------------------------------------------------------------------------

function SettingsPanel({ detail, editable, onChanged }: { detail: Detail; editable: boolean; onChanged: () => void }) {
  const s = detail.sale;
  const [endsAt, setEndsAt] = useState(toLocalInput(s.endsAt ? new Date(s.endsAt) : null));
  const [tags, setTags] = useState(s.tagsAdd.join(", "));
  const [elasticity, setElasticity] = useState(String(s.elasticity));
  const pushed = !!s.sitooPricelistId || detail.items.some((i) => i.appliedPercent != null);
  const save = async (body: Record<string, unknown>) => {
    try {
      await api(`/api/eos-sales/${s.id}`, "PATCH", body);
      toast.success("Saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
    onChanged();
  };
  const action = async (a: string, confirmText: string) => {
    if (!window.confirm(confirmText)) return;
    try {
      const r = await api(`/api/eos-sales/${s.id}`, "POST", { action: a });
      toast.success(r.result);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
    onChanged();
  };
  return (
    <Panel title="Sale">
      <div className="flex flex-wrap items-end gap-6">
        <div className="flex flex-col gap-1.5">
          <Label>Ends (full prices back)</Label>
          <div className="flex gap-2">
            <Input type="datetime-local" className="w-56" disabled={!editable} value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
            <Button variant="outline" disabled={!editable} onClick={() => save({ endsAt: endsAt ? new Date(endsAt).toISOString() : null })}>Save</Button>
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>Channels</Label>
          <div className="flex h-10 items-center gap-4">
            {(["SHOPIFY", "SITOO"] as const).map((c) => (
              <label key={c} className="flex items-center gap-2">
                <Checkbox
                  checked={s.channels.includes(c)}
                  disabled={!editable || pushed}
                  onCheckedChange={(v) => save({ channels: v ? [...s.channels, c] : s.channels.filter((x) => x !== c) })}
                />
                {c === "SHOPIFY" ? "Online (Shopify)" : "Stores (Sitoo)"}
              </label>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>Round prices to</Label>
          <select className="h-10 border border-line bg-paper px-3 text-body" disabled={!editable || pushed} value={s.rounding} onChange={(e) => save({ rounding: Number(e.target.value) })}>
            {[1, 5, 10, 50, 100].map((r) => <option key={r} value={r}>{r} kr</option>)}
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>Online tags while discounted</Label>
          <div className="flex gap-2">
            <Input className="w-44" disabled={!editable} value={tags} onChange={(e) => setTags(e.target.value)} />
            <Button variant="outline" disabled={!editable} onClick={() => save({ tagsAdd: tags })}>Save</Button>
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label title="How strongly sales respond to a discount, for the weeks-to-sell-out estimate. 2: 25% off sells ~1.8×, 50% off ~4×. 1.5 is gentler, 3 stronger.">Elasticity (sell-out estimate)</Label>
          <div className="flex gap-2">
            <Input className="w-20" inputMode="decimal" value={elasticity} onChange={(e) => setElasticity(e.target.value)} />
            <Button variant="outline" onClick={() => save({ elasticity: Number(elasticity.replace(",", ".")) })}>Save</Button>
          </div>
        </div>
        <div className="ml-auto flex gap-2">
          {(s.state === "ACTIVE" || s.state === "ENDING") && (
            <Button variant="destructive" onClick={() => action("end", "End the sale now? Every price this sale set goes back to what it was before, online and in the stores.")}>End sale now</Button>
          )}
          {(s.state === "DRAFT" || (s.state === "ACTIVE" && !pushed)) && (
            <Button variant="ghost" onClick={() => action("cancel", "Cancel this sale? Nothing has been pushed; scheduled rounds are unscheduled.")}>Cancel sale</Button>
          )}
        </div>
      </div>
      <p className="mt-3 text-meta text-muted-foreground">
        Each channel discounts off its own full price (Shopify&apos;s, the till&apos;s), carried forward from round to round. A sale never raises a price. Stores: one Sitoo price list and voucher for the whole sale.
        {detail.sale.candidatesAt && ` List refreshed ${fmtWhen(new Date(detail.sale.candidatesAt))}.`}
      </p>
    </Panel>
  );
}

function RoundsPanel({ detail, editable, onChanged }: { detail: Detail; editable: boolean; onChanged: () => void }) {
  const s = detail.sale;
  const call = async (url: string, method: string, body?: unknown, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    try {
      const r = await api(url, method, body);
      if (r.result) toast.success(r.result);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
    onChanged();
  };
  return (
    <Panel title="Rounds" description="Each round lists only what changes; everything else carries from the round before."
      actions={editable && <Button variant="outline" size="sm" onClick={() => call(`/api/eos-sales/${s.id}/rounds`, "POST", {})}>Add round</Button>}>
      <div className="flex flex-col divide-y divide-line">
        {s.rounds.map((r) => <RoundRow key={`${r.id}|${r.name}|${r.startsAt}|${r.storesStartsAt}`} saleId={s.id} r={r} sale={s} editable={editable} call={call} counts={roundCounts(detail, r)} />)}
      </div>
    </Panel>
  );
}

function roundCounts(detail: Detail, r: Round) {
  let own = 0, on = 0;
  for (const it of detail.items) {
    if (it.excluded) continue;
    if (it.d[r.id] != null) own++;
    if ((effectivePercent(detail.sale.rounds, it.d, r.number) ?? 0) > 0) on++;
  }
  return { own, on };
}

/** Where a live round is live: "online", "in the stores" or both. */
function liveWhere(r: Round, sale: { onlineRound: number | null; storesRound: number | null }): string {
  const on = sale.onlineRound === r.number, st = sale.storesRound === r.number;
  return on && st ? "Live" : on ? "Live online" : st ? "Live in stores" : "Live";
}

function RoundRow({ saleId, r, sale, editable, call, counts }: {
  saleId: string;
  r: Round;
  sale: { onlineRound: number | null; storesRound: number | null };
  editable: boolean;
  call: (url: string, method: string, body?: unknown, confirmText?: string) => Promise<void>;
  counts: { own: number; on: number };
}) {
  const asInput = (d: string | null) => toLocalInput(d ? new Date(d) : null);
  const [name, setName] = useState(r.name ?? "");
  const [start, setStart] = useState(asInput(r.startsAt));
  const [storesStart, setStoresStart] = useState(asInput(r.storesStartsAt));
  // Round 1 usually launches online and in the stores on different days, so it
  // shows both; later rounds share one start unless a store start is added.
  const [separate, setSeparate] = useState(r.number === 1 || !!r.storesStartsAt);
  const [cap, setCap] = useState(r.suggestMax == null ? "" : String(r.suggestMax));
  const [suggesting, setSuggesting] = useState(false);
  /** Suggest this round from the previous round's sales: a dry run shows the spread, then it is written. */
  const resuggest = async () => {
    const u = `${url}/resuggest`;
    setSuggesting(true);
    try {
      const dry = await api(u, "POST", { dryRun: true });
      const spread = Object.entries(dry.counts as Record<string, number>).sort(([a], [b]) => parseFloat(a) - parseFloat(b) || a.localeCompare(b)).map(([k, n]) => `${k}${/\d$/.test(k) ? "%" : ""}: ${n}`).join(", ");
      if (!window.confirm(`Suggest ${r.name ?? `round ${r.number}`} from ${dry.daysObserved} days of sales?\n\n${spread}\n\nReplaces this round's suggestions. No discount is set until someone uses one.`)) return;
      await api(u, "POST", {});
      toast.success("Suggestions written — see the Suggested column");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSuggesting(false);
      await call(url, "PATCH", {}); // reload through the panel's refresh
    }
  };
  const url = `/api/eos-sales/${saleId}/rounds/${r.id}`;
  const notLive = r.state === "DRAFT" || r.state === "SCHEDULED";
  const startedOnline = sale.onlineRound != null && sale.onlineRound >= r.number;
  const startedStores = sale.storesRound != null && sale.storesRound >= r.number;
  const iso = (v: string) => (v ? new Date(v).toISOString() : null);
  return (
    <div className="flex flex-wrap items-end gap-3 py-2">
      <span className="w-8 self-center tabular-nums text-muted-foreground">{r.number}</span>
      <Input className="w-40" disabled={!editable} value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name !== (r.name ?? "") && call(url, "PATCH", { name })} />
      <div className="flex flex-col gap-1">
        <Label className="text-meta uppercase text-muted-foreground">{separate ? "Online" : "Online and stores"}</Label>
        <Input type="datetime-local" className="w-56" disabled={!editable || startedOnline} value={start} onChange={(e) => setStart(e.target.value)}
          onBlur={() => start !== asInput(r.startsAt) && call(url, "PATCH", { startsAt: iso(start) })} />
      </div>
      {separate ? (
        <div className="flex flex-col gap-1">
          <Label className="text-meta uppercase text-muted-foreground" title="Empty = the stores start with online">Stores</Label>
          <Input type="datetime-local" className="w-56" disabled={!editable || startedStores} value={storesStart} onChange={(e) => setStoresStart(e.target.value)}
            onBlur={() => storesStart !== asInput(r.storesStartsAt) && call(url, "PATCH", { storesStartsAt: iso(storesStart) })} />
        </div>
      ) : (
        editable && notLive && <Button size="sm" variant="ghost" className="self-center" onClick={() => setSeparate(true)}>+ Separate store start</Button>
      )}
      <div className="flex flex-col gap-1">
        <Label className="text-meta uppercase text-muted-foreground" title="The deepest discount the model may suggest for this round">Max suggested</Label>
        <Input className="w-20" inputMode="numeric" disabled={!editable} value={cap} placeholder="—" onChange={(e) => setCap(e.target.value.replace(/[^0-9]/g, ""))}
          onBlur={() => cap !== (r.suggestMax == null ? "" : String(r.suggestMax)) && call(url, "PATCH", { suggestMax: cap ? Number(cap) : null })} />
      </div>
      <div className="flex items-center gap-3 self-center">
        <StatusBadge {...ROUND_BADGE[r.state]} {...(r.state === "LIVE" ? { label: liveWhere(r, sale) } : {})} />
        <span className="text-meta tabular-nums text-muted-foreground">{counts.own} set here · {counts.on} discounted</span>
      </div>
      {editable && (
        <div className="ml-auto flex gap-2 self-center">
          {r.state === "DRAFT" && <Button size="sm" variant="outline" onClick={() => call(url, "PATCH", { action: "schedule" })}>Schedule</Button>}
          {r.state === "SCHEDULED" && <Button size="sm" variant="ghost" onClick={() => call(url, "PATCH", { action: "unschedule" })}>Unschedule</Button>}
          {notLive && (
            <Button size="sm" variant="outline" onClick={() => call(url, "PATCH", { action: "start" }, `Start ${r.name ?? `round ${r.number}`} now, online and in the stores? Its prices are pushed right away.`)}>Start now</Button>
          )}
          {notLive && r.number > 1 && (
            <Button size="sm" variant="outline" disabled={suggesting} onClick={resuggest}
              title="Suggest this round's discounts from how each product sold at its current discount, and its stock. Advice only.">
              {suggesting ? "Suggesting…" : "Suggest from sales"}
            </Button>
          )}
          {notLive && <Button size="sm" variant="ghost" onClick={() => call(url, "DELETE", undefined, `Delete ${r.name ?? `round ${r.number}`} and every discount set in it?`)}>Delete</Button>}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Size curtain
// ---------------------------------------------------------------------------

/** Short store names for the column heads: "Livid Oslo" → "Oslo", the warehouse → "Whs". */
const shortLoc = (l: string) => (/sentrallager/i.test(l) ? "Whs" : l.replace(/^Livid\s+/i, ""));

/**
 * One product's sizes, read live when opened: stock per location, units sold,
 * the till's and the shop's price, and what each round makes of them. Sizes can
 * carry their own prices (Paraboot Adonis 7 is 6,100 in the tills, the rest
 * 5,900), so each size's sale price is worked out from its own.
 */
function SizesCurtain({ saleId, item, rounds, rounding, days }: { saleId: string; item: Item; rounds: Round[]; rounding: number; days: number }) {
  const { data, isLoading, error } = useQuery<ItemSizes>({
    queryKey: ["eos-sizes", saleId, item.id, days],
    queryFn: async () => {
      const r = await fetch(`/api/eos-sales/${saleId}/items/${item.id}/sizes`);
      if (!r.ok) throw new Error((await r.json()).error);
      return r.json();
    },
    staleTime: 60_000,
  });
  const indent = { paddingLeft: COL.check + 44 };
  if (isLoading) return <div style={indent} className="py-3 text-meta text-muted-foreground">Reading sizes from Loom, Sitoo and Shopify…</div>;
  if (error || !data) return <div style={indent} className="py-3 text-meta">Sizes not read: {error instanceof Error ? error.message : "unknown"}</div>;
  const locs = data.locations;
  // Store names are long ("Stavanger", "Trondheim"): wide enough for them, truncated beyond.
  const cell = "w-24 shrink-0 truncate px-1 text-right tabular-nums";
  const priceCell = "w-24 shrink-0 px-1 text-right tabular-nums";
  const total = (f: (r: ItemSizes["sizes"][number]) => number) => data.sizes.reduce((n, r) => n + f(r), 0);
  return (
    <div style={indent} className="py-2 pr-4 text-meta">
      <div className="flex items-center gap-3 text-muted-foreground uppercase" style={{ height: SIZES_HEAD - 8 }}>
        <div className="w-20 shrink-0">Size</div>
        {locs.map((l) => <div key={l} className={cell} title={l}>{shortLoc(l)}</div>)}
        <div className={cn(cell, "text-ink")}>Total</div>
        <div className="w-24 shrink-0 px-1 text-right" title={`Units sold, last ${days} days: stores / online`}>Sold {days}d</div>
        <div className={priceCell}>Till</div>
        <div className={priceCell} title="Shopify's price now (and compare-at when reduced)">Online</div>
        {rounds.map((r) => (
          <div key={r.id} className={priceCell} title={`Sale price in ${r.name ?? `round ${r.number}`}: online / till where they differ`}>{r.name ?? `R${r.number}`}</div>
        ))}
        <div className="w-44 shrink-0 pl-4" title="What this sale has set in the shops">Set by the sale</div>
      </div>
      {data.sizes.map((s) => {
        const onlineFull = s.onlinePrice == null ? null : Math.max(s.onlinePrice, s.onlineCompareAt ?? 0);
        const stock = s.stores + s.warehouse;
        return (
          <div key={s.sku} className={cn("flex items-center gap-3 border-t border-line/60", stock === 0 && "text-subtle")} style={{ height: SIZE_ROW }}>
            <div className="w-20 shrink-0 truncate text-ink" title={s.sku}>
              {s.size}
              {s.shopifyOnly && <span className="ml-1 text-subtle" title="Shopify sells this size; Origio does not hold it">*</span>}
            </div>
            {locs.map((l) => <div key={l} className={cell}>{s.stock[l] ?? <span className="text-subtle">·</span>}</div>)}
            <div className={cn(cell, "font-medium", stock ? "text-ink" : "text-subtle")}>{stock}</div>
            <div className="w-24 shrink-0 px-1 text-right tabular-nums">{s.soldStores}/{s.soldOnline}</div>
            <div className={priceCell}>{kr(s.tillPrice)}</div>
            <div className={priceCell}>
              {s.onlineCompareAt && s.onlinePrice != null && s.onlineCompareAt > s.onlinePrice ? (
                <><span className="text-ink">{kr(s.onlinePrice)}</span> <span className="text-subtle line-through">{kr(s.onlineCompareAt)}</span></>
              ) : kr(s.onlinePrice)}
            </div>
            {rounds.map((r) => {
              const pct = item.excluded ? 0 : effectivePercent(rounds, item.d, r.number) ?? 0;
              if (!pct) return <div key={r.id} className={cn(priceCell, "text-subtle")}>full</div>;
              // Online never above what it is now (a sale never raises a price).
              const on = onlineFull == null ? null : Math.min(eosSalePrice(onlineFull, pct, rounding), s.onlinePrice ?? Infinity);
              const till = s.tillPrice == null ? null : eosSalePrice(s.tillPrice, pct, rounding);
              const same = on == null || till == null || on === till;
              return (
                <div key={r.id} className={cn(priceCell, "text-ink")} title={`${pct}% off`}>
                  {same ? kr(on ?? till) : <>{kr(on)} <span className="text-muted-foreground">/ {kr(till)}</span></>}
                </div>
              );
            })}
            <div className="w-44 shrink-0 truncate pl-4 text-muted-foreground">
              {s.salePrice == null && s.sitooSalePrice == null ? "—" : `online ${kr(s.salePrice)} · till ${kr(s.sitooSalePrice)}`}
            </div>
          </div>
        );
      })}
      <div className="flex items-center gap-3 border-t border-ink/40 text-ink" style={{ height: SIZE_ROW }}>
        <div className="w-20 shrink-0 uppercase text-muted-foreground">All sizes</div>
        {locs.map((l) => <div key={l} className={cell}>{total((r) => r.stock[l] ?? 0)}</div>)}
        <div className={cn(cell, "font-medium")}>{total((r) => r.stores + r.warehouse)}</div>
        <div className="w-24 shrink-0 px-1 text-right tabular-nums">{total((r) => r.soldStores)}/{total((r) => r.soldOnline)}</div>
      </div>
      {data.errors.length > 0 && <div className="pt-1 text-muted-foreground">Partly read: {data.errors.join("; ")}</div>}
    </div>
  );
}

/** The sales window: 7, 14, 30, 60, 90 days or a custom number (1–365). */
function SalesWindow({ days, disabled, onChange }: { days: number; disabled: boolean; onChange: (d: number) => void }) {
  const preset = (SALES_WINDOWS as readonly number[]).includes(days);
  const [custom, setCustom] = useState(!preset);
  const [text, setText] = useState(preset ? "" : String(days));
  const apply = () => {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1 || n > 365) { toast.error("1 to 365 days"); return; }
    if (n !== days) onChange(n);
  };
  return (
    <div className="flex flex-col gap-1">
      <Label className="text-meta uppercase text-muted-foreground" title="The sales history behind sold, sell-through and weeks to sell out. Changing it re-counts the whole list (~30 s the first time).">Sales window</Label>
      <div className="flex gap-2">
        <select aria-label="Sales window" className="h-10 border border-line bg-paper px-3 text-body" disabled={disabled}
          value={custom ? "custom" : String(days)}
          onChange={(e) => {
            if (e.target.value === "custom") { setCustom(true); setText(String(days)); return; }
            setCustom(false);
            onChange(Number(e.target.value));
          }}>
          {SALES_WINDOWS.map((d) => <option key={d} value={d}>{d} days</option>)}
          <option value="custom">Custom…</option>
        </select>
        {custom && (
          <>
            <Input className="w-20" inputMode="numeric" disabled={disabled} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && apply()} />
            <Button variant="outline" disabled={disabled} onClick={apply}>Apply</Button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * A vendor's % for the editing round: type and press Enter to set it on every
 * product in the group. Shows the group's discount when they all share one.
 */
function VendorPercent({ label, common, onApply }: { label: string; common: number | null; onApply: (p: number) => void }) {
  const [v, setV] = useState("");
  const apply = () => {
    const n = Number(v.trim().replace("%", ""));
    if (v.trim() === "") return;
    if (!Number.isInteger(n) || n < 0 || n > 90) { toast.error("Whole number from 0 to 90"); return; }
    onApply(n);
    setV("");
    toast.success(`${n}% set for ${label}`);
  };
  return (
    <div className="relative w-12" title={`Set % for ${label} — press Enter`}>
      <input
        aria-label={`Percent off for ${label}`}
        inputMode="numeric"
        value={v}
        placeholder={common ? String(common) : ""}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") apply();
          if (e.key === "Escape") setV("");
        }}
        className="h-7 w-12 border border-dashed border-line bg-paper pr-4 text-right tabular-nums placeholder:text-subtle focus:border-solid focus:border-ink focus:outline-none"
      />
      <span className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 text-[11px] text-subtle">%</span>
    </div>
  );
}
