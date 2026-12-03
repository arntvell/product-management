"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Notice } from "@/components/ui/notice";
import { BulkBar } from "@/components/ui/bulk-bar";
import { StatusBadge, type ProductStatus } from "@/components/ui/status-badge";
import { gridHead, gridNumeric, gridRow, gridRowSelected } from "@/components/ui/grid";
import { cn } from "@/lib/utils";
import type { StockCandidate, StockCandidates } from "@/lib/flash-sales/stock";

// ---------------------------------------------------------------------------
// Types and helpers
// ---------------------------------------------------------------------------

type SaleState = "DRAFT" | "SCHEDULED" | "STARTING" | "LIVE" | "ENDING" | "ENDED" | "CANCELLED";

interface Sale {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  percentOff: number;
  channels: string[];
  selection: { skus?: string[] };
  tagsAdd: string[];
  state: SaleState;
  sitooResult: string | null;
  lastResult: string | null;
  /** Products per state, once started. */
  counts?: Record<string, number>;
}

/** Products in a sale: as started if it has, else as picked. */
const productCount = (s: Sale) => {
  const started = Object.values(s.counts ?? {}).reduce((n, c) => n + c, 0);
  return started || (s.selection.skus?.length ?? 0);
};

interface SaleDetail extends Sale {
  products: {
    id: string;
    title: string;
    state: string;
    note: string | null;
    variants: { sku: string; origPrice: string | null; salePrice: string | null; sitooPrice: string | null; sitooSalePrice: string | null }[];
  }[];
}

const STATE_BADGE: Record<SaleState, { status: ProductStatus; label: string }> = {
  DRAFT: { status: "draft", label: "Draft" },
  SCHEDULED: { status: "pending", label: "Scheduled" },
  STARTING: { status: "syncing", label: "Starting" },
  LIVE: { status: "live", label: "Live" },
  ENDING: { status: "syncing", label: "Ending" },
  ENDED: { status: "archived", label: "Ended" },
  CANCELLED: { status: "archived", label: "Cancelled" },
};

const TZ = "Europe/Oslo";
const fmtDay = (d: Date) => d.toLocaleDateString("nb-NO", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" });
const fmtTime = (d: Date) => d.toLocaleTimeString("nb-NO", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
const fmtWhen = (d: Date) => `${fmtDay(d)} ${fmtTime(d)}`;
const kr = (v: number | string | null | undefined) => (v == null ? "—" : `${Number(v).toLocaleString("nb-NO")}`);

/** Sale prices land on whole tens, as past sale lists did. */
const ROUNDING = 10;
const salePrice = (price: number, pct: number) => Math.round((price * (1 - pct / 100)) / ROUNDING) * ROUNDING;

/** A Date as the value of a datetime-local input, in the browser's zone. */
function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Midnight tonight, in the browser's zone. */
function nextMidnight(): Date {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Sales run every other day: the slot after the last one planned, or tonight. */
function nextSlot(sales: Sale[]): Date {
  const planned = sales
    .filter((s) => ["SCHEDULED", "STARTING", "LIVE"].includes(s.state))
    .map((s) => new Date(s.startsAt).getTime());
  const after = planned.length ? new Date(Math.max(...planned) + 2 * 86_400_000) : nextMidnight();
  return after.getTime() > Date.now() ? after : nextMidnight();
}

const splitList = (s: string) => [...new Set(s.split(/[\n,;\t]+/).map((x) => x.trim()).filter(Boolean))];

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body as T;
}

type SortKey = "stock" | "slow" | "sold" | "name";

/** Weeks the stock lasts at the recent pace. Infinity when nothing sold. */
function coverWeeks(r: StockCandidate, days: number): number {
  const perWeek = ((r.soldStores + r.soldOnline) / days) * 7;
  return perWeek > 0 ? r.onHand / perWeek : Infinity;
}

// ---------------------------------------------------------------------------
// Page: pick products → name and discount → push
// ---------------------------------------------------------------------------

export function FlashSalesPage() {
  const qc = useQueryClient();

  // The sale
  const [name, setName] = useState("");
  const [percent, setPercent] = useState("30");
  const [startMode, setStartMode] = useState<"now" | "later">("later");
  const [start, setStart] = useState(() => toLocalInput(nextMidnight()));
  const startTouched = useRef(false);
  /** The scheduled or draft sale loaded into the form, when editing one. */
  const [editing, setEditing] = useState<Sale | null>(null);
  const [hours, setHours] = useState("24");
  const [tags, setTags] = useState("flash_sale");
  const [online, setOnline] = useState(true);
  const [stores, setStores] = useState(true);
  const [busy, setBusy] = useState(false);

  // The picker
  const [season, setSeason] = useState("");
  const [search, setSearch] = useState("");
  const [brand, setBrand] = useState("");
  const [category, setCategory] = useState("");
  const [minStock, setMinStock] = useState("");
  const [sort, setSort] = useState<SortKey>("stock");
  // Keyed by colourway SKU. Null when the product is not in the list shown
  // (an edited sale's product from another season): kept, not lost.
  const [picked, setPicked] = useState<Map<string, StockCandidate | null>>(new Map());

  const stock = useQuery<StockCandidates>({
    queryKey: ["flash-stock", season],
    queryFn: () => api(`/api/flash-sales/stock${season ? `?season=${encodeURIComponent(season)}` : ""}`),
    staleTime: 10 * 60_000,
  });
  const days = stock.data?.salesDays ?? 28;
  const all = useMemo(() => stock.data?.rows ?? [], [stock.data]);
  const brands = useMemo(() => [...new Set(all.map((r) => r.brand).filter(Boolean))].sort(), [all]);
  const categories = useMemo(() => [...new Set(all.map((r) => r.category ?? "").filter(Boolean))].sort(), [all]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const min = Number(minStock) || 1; // nothing on hand, nothing to sell
    const out = all.filter(
      (r) =>
        r.onHand >= min &&
        (!brand || r.brand === brand) &&
        (!category || r.category === category) &&
        (!q || `${r.title} ${r.brand} ${r.category ?? ""} ${r.colorwaySku}`.toLowerCase().includes(q))
    );
    const sold = (r: StockCandidate) => r.soldStores + r.soldOnline;
    out.sort((a, b) => {
      if (sort === "name") return a.title.localeCompare(b.title);
      if (sort === "sold") return sold(b) - sold(a) || b.onHand - a.onHand;
      if (sort === "slow") return coverWeeks(b, days) - coverWeeks(a, days) || b.onHand - a.onHand;
      return b.onHand - a.onHand;
    });
    return out;
  }, [all, search, brand, category, minStock, sort, days]);

  const sales = useQuery<{ sales: Sale[] }>({
    queryKey: ["flash-sales"],
    queryFn: () => api("/api/flash-sales"),
    refetchInterval: 30_000,
  });
  // A product already in a live or coming sale is marked, not hidden.
  const inOtherSale = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of sales.data?.sales ?? []) {
      if (!["SCHEDULED", "STARTING", "LIVE"].includes(s.state) || s.id === editing?.id) continue;
      for (const sku of s.selection.skus ?? []) {
        const k = sku.toUpperCase();
        const label = `${s.name} (${fmtDay(new Date(s.startsAt))})`;
        m.set(k, m.has(k) ? `${m.get(k)}, ${label}` : label);
      }
    }
    return m;
  }, [sales.data, editing]);

  // Until a start is typed, offer the next free every-other-day slot.
  useEffect(() => {
    if (sales.data && !startTouched.current && !editing) setStart(toLocalInput(nextSlot(sales.data.sales)));
  }, [sales.data, editing]);

  const resetForm = () => {
    setEditing(null);
    setPicked(new Map());
    setName("");
  };

  const loadSale = (s: Sale) => {
    const bySku = new Map(all.map((r) => [r.colorwaySku.toUpperCase(), r]));
    setEditing(s);
    setName(s.name);
    setPercent(String(s.percentOff));
    setStartMode("later");
    setStart(toLocalInput(new Date(s.startsAt)));
    startTouched.current = true;
    setHours(String(Math.round(((+new Date(s.endsAt) - +new Date(s.startsAt)) / 3_600_000) * 100) / 100));
    setTags(s.tagsAdd.join(", "));
    setOnline(s.channels.includes("SHOPIFY"));
    setStores(s.channels.includes("SITOO"));
    setPicked(new Map((s.selection.skus ?? []).map((sku) => [bySku.get(sku.toUpperCase())?.colorwaySku ?? sku, bySku.get(sku.toUpperCase()) ?? null])));
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const toggle = (r: StockCandidate) =>
    setPicked((p) => {
      const n = new Map(p);
      if (n.has(r.colorwaySku)) n.delete(r.colorwaySku);
      else n.set(r.colorwaySku, r);
      return n;
    });
  const allShownPicked = rows.length > 0 && rows.every((r) => picked.has(r.colorwaySku));
  const toggleShown = () =>
    setPicked((p) => {
      const n = new Map(p);
      if (allShownPicked) rows.forEach((r) => n.delete(r.colorwaySku));
      else rows.forEach((r) => n.set(r.colorwaySku, r));
      return n;
    });

  const pct = Number(percent);
  const pctOk = Number.isInteger(pct) && pct >= 1 && pct <= 90;
  // For the hint only; push() takes the time again when it is pressed, so a
  // page left open does not shorten a "now" sale.
  const saleWindow = (from: Date) => ({ startsAt: from, endsAt: new Date(from.getTime() + (Number(hours) || 0) * 3_600_000) });
  const { endsAt } = saleWindow(startMode === "now" ? new Date() : new Date(start));
  const pickedStock = [...picked.values()].reduce((n, r) => n + (r?.onHand ?? 0), 0);
  const pickedElsewhere = [...picked.values()].filter((r) => r === null).length;

  const push = async () => {
    const { startsAt, endsAt } = saleWindow(startMode === "now" ? new Date() : new Date(start));
    const channels = [online && "SHOPIFY", stores && "SITOO"].filter(Boolean) as string[];
    const problem = !picked.size
      ? "Pick at least one product."
      : !name.trim()
        ? "Give the sale a name."
        : !pctOk
          ? "Percent off must be a whole number from 1 to 90."
          : !channels.length
            ? "Pick online, stores or both."
            : !(Number(hours) > 0)
              ? "Hours must be more than 0."
              : startMode === "later" && Number.isNaN(startsAt.getTime())
                ? "Pick a start time."
                : startMode === "later" && startsAt.getTime() < Date.now() - 60_000
                  ? "The start time has passed — pick a later one, or Now."
                  : null;
    if (problem) {
      toast.error(problem);
      return;
    }

    const where = channels.map((c) => (c === "SHOPIFY" ? "online" : "in the stores")).join(" and ");
    const when = startMode === "now" ? "now" : fmtWhen(startsAt);
    const verb = startMode === "now" ? "Push" : editing ? "Save" : "Schedule";
    if (!confirm(`${verb} "${name.trim()}": −${pct}% on ${picked.size} product(s) ${where}.\nStarts ${when}, ends ${fmtWhen(endsAt)}.`)) return;

    setBusy(true);
    try {
      const body = {
        name: name.trim(),
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        percentOff: pct,
        rounding: ROUNDING,
        channels,
        selection: { skus: [...picked.keys()] },
        tagsAdd: splitList(tags),
        tagsRemove: [],
      };
      const act = (id: string, action: string) =>
        api<{ result: string }>(`/api/flash-sales/${id}`, { method: "POST", body: JSON.stringify({ action }) });
      let id: string;
      if (editing) {
        await api(`/api/flash-sales/${editing.id}`, { method: "PUT", body: JSON.stringify(body) });
        id = editing.id;
        if (startMode === "later" && editing.state === "DRAFT") await act(id, "schedule");
      } else {
        // "Now" is created as a draft and started here, so the five-minute
        // job does not race this request for it.
        const r = await api<{ sale: Sale }>("/api/flash-sales", {
          method: "POST",
          body: JSON.stringify({ ...body, schedule: startMode === "later" }),
        });
        id = r.sale.id;
      }
      if (startMode === "now") {
        toast.message("Pushing prices and tags…");
        toast.success((await act(id, "start")).result);
      } else {
        // Ready for the next one: same discount and length, two days on.
        const next = new Date(startsAt.getTime() + 2 * 86_400_000);
        if (!editing) setStart(toLocalInput(next));
        toast.success(editing ? `Saved · starts ${fmtWhen(startsAt)}` : `Scheduled for ${fmtWhen(startsAt)}. Next one is set to ${fmtWhen(next)}.`);
      }
      resetForm();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      qc.invalidateQueries({ queryKey: ["flash-sales"] });
    }
  };

  const pushLabel = busy ? "Working…" : startMode === "now" ? "Push now" : editing ? "Save changes" : "Schedule";

  return (
    <>
      <PageHeader eyebrow="Shopify + Sitoo · live store and tills" title="Flash sales">
        <p className="max-w-3xl text-body text-muted-foreground">
          Pick the products, name the sale, set the discount and push. Shopify gets the sale price with the old one struck
          through, plus the tags; the stores get the same price through a Sitoo price list. When the time is up, everything is put
          back on its own.
        </p>
      </PageHeader>

      <div className="flex flex-col gap-4 px-8 py-6">
        {/* 1. The sale */}
        <Panel
          title={editing ? `Editing: ${editing.name}` : "New sale"}
          description={
            picked.size
              ? `${picked.size} product(s) picked · ${pickedStock.toLocaleString("nb-NO")} units on hand${
                  pickedElsewhere ? ` (${pickedElsewhere} not in the season shown)` : ""
                }`
              : "Pick products in the list below"
          }
          actions={
            <>
              {editing && (
                <Button variant="ghost" onClick={resetForm} disabled={busy}>
                  Stop editing
                </Button>
              )}
              <Button onClick={push} disabled={busy || !picked.size}>
                {pushLabel}
              </Button>
            </>
          }
        >
          <div className="grid gap-4 md:grid-cols-6">
            <Field label="Name" className="md:col-span-2">
              <Input value={name} placeholder="e.g. Flash 3/12 knitwear" onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Percent off" hint={`Rounded to nearest ${ROUNDING} kr`}>
              <Input inputMode="numeric" value={percent} onChange={(e) => setPercent(e.target.value)} />
            </Field>
            <Field label="Starts" hint={startMode === "later" && !editing ? "Next free slot, every other day" : undefined}>
              <select
                className="h-10 w-full border border-line bg-paper px-3 text-body"
                value={startMode}
                onChange={(e) => setStartMode(e.target.value as "now" | "later")}
              >
                <option value="later">Schedule</option>
                <option value="now">Now</option>
              </select>
              {startMode === "later" && (
                <Input
                  type="datetime-local"
                  value={start}
                  onChange={(e) => {
                    startTouched.current = true;
                    setStart(e.target.value);
                  }}
                />
              )}
            </Field>
            <Field label="Hours" hint={Number.isNaN(endsAt.getTime()) ? "" : `Ends ${fmtWhen(endsAt)}`}>
              <Input inputMode="decimal" value={hours} onChange={(e) => setHours(e.target.value)} />
            </Field>
            <Field label="Tags added online" hint="Taken off again at the end">
              <Input value={tags} onChange={(e) => setTags(e.target.value)} />
            </Field>
          </div>
          <div className="mt-4 flex flex-wrap gap-6">
            <label className="flex items-center gap-2 text-body">
              <Checkbox checked={online} onCheckedChange={(v) => setOnline(v === true)} /> Online (Shopify)
            </label>
            <label className="flex items-center gap-2 text-body">
              <Checkbox checked={stores} onCheckedChange={(v) => setStores(v === true)} /> Stores (Sitoo)
            </label>
          </div>
        </Panel>

        {/* 2. The products */}
        <Panel title="Products" description={`Live online and in the stores. Stock from Loom; sold is the last ${days} days.`} flush>
          <div className="flex flex-wrap gap-2 border-b border-line p-4">
            <Input className="min-w-48 flex-1" placeholder="Search name, brand, SKU" value={search} onChange={(e) => setSearch(e.target.value)} />
            <FilterSelect label="Season" value={season || stock.data?.season || ""} onChange={setSeason} options={stock.data?.seasons ?? []} names={{ NOW: "Selling now", ALL: "All seasons" }} />
            <FilterSelect label="Brand" value={brand} onChange={setBrand} options={brands} all="All brands" />
            <FilterSelect label="Category" value={category} onChange={setCategory} options={categories} all="All categories" />
            <Input className="w-28" inputMode="numeric" placeholder="Min stock" value={minStock} onChange={(e) => setMinStock(e.target.value)} />
            <FilterSelect
              label="Sort"
              value={sort}
              onChange={(v) => setSort(v as SortKey)}
              options={["stock", "slow", "sold", "name"]}
              names={{ stock: "Most stock", slow: "Slowest movers", sold: "Best sellers", name: "Name" }}
            />
          </div>

          {stock.data?.salesError && (
            <div className="border-b border-line p-4">
              <Notice title="Sales could not be read">Stock still shows; the sold columns read 0. {stock.data.salesError}</Notice>
            </div>
          )}

          {picked.size > 0 && (
            <BulkBar count={picked.size} onClear={() => setPicked(new Map())} className="sticky top-0 z-10">
              <Button variant="inverse" size="sm" onClick={push} disabled={busy}>
                {pushLabel}
              </Button>
            </BulkBar>
          )}

          {stock.isLoading && <p className="p-5 text-body text-muted-foreground">Reading stock from Loom and sales from Sitoo and Shopify…</p>}
          {stock.error && <p className="p-5 text-body">Could not read products: {(stock.error as Error).message}</p>}

          {stock.data && (
            <div className="overflow-x-auto">
              <div className={cn(gridHead, "flex min-w-[880px] items-center gap-3 px-4 py-2")}>
                <Checkbox aria-label="Pick every product shown" checked={allShownPicked} onCheckedChange={toggleShown} />
                <span className="flex-1">Product · {rows.length}</span>
                <span className={cn(gridNumeric, "w-32")}>Price → sale</span>
                <span className={cn(gridNumeric, "w-16")}>Stock</span>
                <span className={cn(gridNumeric, "w-24")}>Wh / stores</span>
                <span className={cn(gridNumeric, "w-20")}>Sold stores</span>
                <span className={cn(gridNumeric, "w-20")}>Sold online</span>
                <span className={cn(gridNumeric, "w-20")}>Weeks left</span>
              </div>
              {rows.map((r) => {
                const sel = picked.has(r.colorwaySku);
                const other = inOtherSale.get(r.colorwaySku.toUpperCase());
                const wk = coverWeeks(r, days);
                return (
                  <label
                    key={r.colorwayId}
                    className={cn(gridRow, sel && gridRowSelected, "flex min-w-[880px] cursor-pointer items-center gap-3 px-4 py-2")}
                  >
                    <Checkbox checked={sel} onCheckedChange={() => toggle(r)} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-body">{r.title}</span>
                      <span className="truncate text-fine text-muted-foreground">
                        {r.brand}
                        {r.category ? ` · ${r.category}` : ""} · {r.season} · {r.colorwaySku}
                        {!r.online ? " · stores only" : !r.inStores ? " · online only" : ""}
                        {other ? ` · also in ${other}` : ""}
                      </span>
                    </span>
                    <span className={cn(gridNumeric, "w-32 text-body")}>
                      {r.price ? `${kr(r.price)} → ${pctOk ? kr(salePrice(r.price, pct)) : "—"}` : "—"}
                    </span>
                    <span className={cn(gridNumeric, "w-16 text-body")}>{r.onHand}</span>
                    <span className={cn(gridNumeric, "w-24 text-fine text-muted-foreground")}>
                      {r.warehouse} / {r.stores}
                    </span>
                    <span className={cn(gridNumeric, "w-20 text-body")}>{r.soldStores}</span>
                    <span className={cn(gridNumeric, "w-20 text-body")}>{r.soldOnline}</span>
                    <span className={cn(gridNumeric, "w-20 text-body")}>{wk === Infinity ? (r.onHand ? "no sales" : "—") : wk.toFixed(1)}</span>
                  </label>
                );
              })}
              {!rows.length && <p className="p-5 text-body text-muted-foreground">Nothing matches.</p>}
            </div>
          )}
        </Panel>

        {/* 3. What has been pushed */}
        <SalesList
          sales={sales.data?.sales ?? []}
          loading={sales.isLoading}
          editingId={editing?.id ?? null}
          onEdit={loadSale}
          onChanged={() => qc.invalidateQueries({ queryKey: ["flash-sales"] })}
        />
      </div>
    </>
  );
}

function Field({ label, hint, className, children }: { label: string; hint?: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <Label className="text-meta uppercase text-muted-foreground">{label}</Label>
      {children}
      {hint && <span className="text-fine text-muted-foreground">{hint}</span>}
    </div>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
  all,
  names,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: string[];
  all?: string;
  names?: Record<string, string>;
}) {
  return (
    <select
      aria-label={label}
      className="h-10 max-w-56 border border-line bg-paper px-3 text-body"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {all && <option value="">{all}</option>}
      {options.map((o) => (
        <option key={o} value={o}>
          {names?.[o] ?? o}
        </option>
      ))}
    </select>
  );
}

// ---------------------------------------------------------------------------
// Sales pushed: live and coming first, then the rest
// ---------------------------------------------------------------------------

const UPCOMING: SaleState[] = ["STARTING", "LIVE", "ENDING", "SCHEDULED", "DRAFT"];

function SalesList({
  sales,
  loading,
  editingId,
  onEdit,
  onChanged,
}: {
  sales: Sale[];
  loading: boolean;
  editingId: string | null;
  onEdit: (s: Sale) => void;
  onChanged: () => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [showPast, setShowPast] = useState(false);

  // Live and coming sales in date order, a heading per day: the calendar.
  // Ended and cancelled ones below, newest first, folded away.
  const { days, past } = useMemo(() => {
    const coming = sales.filter((s) => UPCOMING.includes(s.state)).sort((a, b) => +new Date(a.startsAt) - +new Date(b.startsAt));
    const byDay = new Map<string, Sale[]>();
    for (const s of coming) {
      const k = fmtDay(new Date(s.startsAt));
      byDay.set(k, [...(byDay.get(k) ?? []), s]);
    }
    return {
      days: [...byDay],
      past: sales.filter((s) => !UPCOMING.includes(s.state)).sort((a, b) => +new Date(b.startsAt) - +new Date(a.startsAt)),
    };
  }, [sales]);
  const open = sales.find((s) => s.id === openId) ?? null;

  const row = (s: Sale) => (
    <button
      key={s.id}
      type="button"
      onClick={() => setOpenId(s.id === openId ? null : s.id)}
      className={cn(gridRow, (s.id === openId || s.id === editingId) && gridRowSelected, "flex w-full flex-col items-start gap-1 px-5 py-3 text-left")}
    >
      <span className="flex w-full items-center justify-between gap-2">
        <span className="truncate text-body">{s.name}</span>
        <StatusBadge {...STATE_BADGE[s.state]} />
      </span>
      <span className="text-fine text-muted-foreground">
        −{s.percentOff}% · {productCount(s)} product(s) · {fmtTime(new Date(s.startsAt))} → {fmtWhen(new Date(s.endsAt))}
      </span>
    </button>
  );

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(280px,380px)_1fr]">
      <Panel title="Calendar" flush>
        {loading && <p className="p-5 text-body text-muted-foreground">Loading…</p>}
        {!loading && !days.length && <p className="p-5 text-body text-muted-foreground">Nothing live or scheduled.</p>}
        {days.map(([day, list]) => (
          <div key={day}>
            <div className={cn(gridHead, "static px-5 py-2")}>{day}</div>
            {list.map(row)}
          </div>
        ))}
        {past.length > 0 && (
          <>
            <button type="button" onClick={() => setShowPast((v) => !v)} className={cn(gridHead, "static w-full px-5 py-2 text-left")}>
              {showPast ? "Hide" : "Show"} earlier · {past.length}
            </button>
            {showPast && past.map(row)}
          </>
        )}
      </Panel>
      <div className="min-w-0">
        {open ? (
          <SaleResults key={open.id} sale={open} onChanged={onChanged} onEdit={() => onEdit(open)} />
        ) : (
          <Panel>
            <p className="text-body text-muted-foreground">Pick a sale to see it, edit it before it starts, or end it early.</p>
          </Panel>
        )}
      </div>
    </div>
  );
}

function SaleResults({ sale, onChanged, onEdit }: { sale: Sale; onChanged: () => void; onEdit: () => void }) {
  const [busy, setBusy] = useState(false);
  const { data, refetch } = useQuery<{ sale: SaleDetail }>({
    queryKey: ["flash-sale", sale.id, sale.state],
    queryFn: () => api(`/api/flash-sales/${sale.id}`),
    refetchInterval: ["STARTING", "ENDING"].includes(sale.state) ? 10_000 : false,
  });
  const detail = data?.sale;
  const skus = sale.selection.skus ?? [];

  const act = async (ask: string, init: RequestInit) => {
    if (!confirm(ask)) return;
    setBusy(true);
    try {
      const r = await api<{ result?: string }>(`/api/flash-sales/${sale.id}`, init);
      toast.success(r.result ?? "Done");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      onChanged();
      refetch();
    }
  };
  const action = (a: string, ask: string) => act(ask, { method: "POST", body: JSON.stringify({ action: a }) });

  return (
    <Panel
      title={sale.name}
      description={`−${sale.percentOff}% · ${fmtWhen(new Date(sale.startsAt))} → ${fmtWhen(new Date(sale.endsAt))} · ${sale.channels
        .map((c) => (c === "SHOPIFY" ? "Online" : "Stores"))
        .join(" + ")}${sale.tagsAdd.length ? ` · tags ${sale.tagsAdd.join(", ")}` : ""}`}
      actions={
        <>
          <StatusBadge {...STATE_BADGE[sale.state]} />
          {["LIVE", "STARTING"].includes(sale.state) && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => action("end", "End this sale now and put every price back?")}>
              End now
            </Button>
          )}
          {sale.state === "ENDING" && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => action("end", "Carry on ending this sale now?")}>
              Continue ending
            </Button>
          )}
          {sale.state === "STARTING" && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => action("start", "Carry on starting this sale now?")}>
              Continue starting
            </Button>
          )}
          {["DRAFT", "SCHEDULED"].includes(sale.state) && (
            <Button size="sm" disabled={busy} onClick={onEdit}>
              Edit
            </Button>
          )}
          {["DRAFT", "SCHEDULED"].includes(sale.state) && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => action("start", "Start this sale now? Prices change straight away.")}>
              Start now
            </Button>
          )}
          {sale.state === "SCHEDULED" && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => action("cancel", "Cancel this sale before it starts?")}>
              Cancel
            </Button>
          )}
          {["DRAFT", "CANCELLED"].includes(sale.state) && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => act("Delete this sale?", { method: "DELETE" })}>
              Delete
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {sale.lastResult && <p className="text-body">{sale.lastResult}</p>}
        {sale.sitooResult && (
          <p className="text-body">
            <span className="text-meta uppercase text-muted-foreground">Stores · </span>
            {sale.sitooResult}
          </p>
        )}
        {detail && !detail.products.length && skus.length > 0 && (
          <p className="text-body text-muted-foreground">
            {skus.length} product(s): {skus.slice(0, 40).join(", ")}
            {skus.length > 40 ? "…" : ""}
          </p>
        )}
        {detail && detail.products.length > 0 && (
          <div className="max-h-[560px] overflow-y-auto border border-line">
            <div className={cn(gridHead, "flex gap-3 px-3 py-2")}>
              <span className="flex-1">Product</span>
              <span className="w-24">Online</span>
              <span className={cn(gridNumeric, "w-32")}>Price</span>
              <span className={cn(gridNumeric, "w-32")}>Stores</span>
            </div>
            {detail.products.map((p) => {
              const v = p.variants.find((x) => x.salePrice != null) ?? p.variants[0];
              const sv = p.variants.find((x) => x.sitooSalePrice != null);
              return (
                <div key={p.id} className={cn(gridRow, "flex gap-3 px-3 py-2")}>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-body">{p.title}</span>
                    {p.note && <span className="text-fine text-muted-foreground">{p.note}</span>}
                  </span>
                  <span className="w-24 text-fine uppercase">{p.state.toLowerCase()}</span>
                  <span className={cn(gridNumeric, "w-32 text-body")}>{v?.salePrice ? `${kr(v.origPrice)} → ${kr(v.salePrice)}` : "—"}</span>
                  <span className={cn(gridNumeric, "w-32 text-body")}>{sv ? `${kr(sv.sitooPrice)} → ${kr(sv.sitooSalePrice)}` : "—"}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Panel>
  );
}
