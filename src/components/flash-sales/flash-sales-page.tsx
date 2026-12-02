"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Notice } from "@/components/ui/notice";
import { MultiSelect } from "@/components/ui/multi-select";
import { StatusBadge, type ProductStatus } from "@/components/ui/status-badge";
import { gridHead, gridNumeric, gridRow, gridRowSelected } from "@/components/ui/grid";
import { useCollections } from "@/hooks/use-collections";
import { cn } from "@/lib/utils";
import type { FlashPlan } from "@/lib/flash-sales/select";
import { StockDrawer } from "./stock-drawer";

// ---------------------------------------------------------------------------
// Types and helpers
// ---------------------------------------------------------------------------

type SaleState = "DRAFT" | "SCHEDULED" | "STARTING" | "LIVE" | "ENDING" | "ENDED" | "CANCELLED";

interface Selection {
  skus: string[];
  collectionIds: string[];
  vendors: string[];
  productTypes: string[];
  tags: string[];
}

interface Sale {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  percentOff: number;
  rounding: number;
  channels: string[];
  selection: Selection;
  tagsAdd: string[];
  tagsRemove: string[];
  state: SaleState;
  sitooResult: string | null;
  lastResult: string | null;
  counts?: Record<string, number>;
}

interface SaleDetail extends Sale {
  products: {
    id: string;
    title: string;
    handle: string | null;
    shopifyProductId: string | null;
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

/** A Date as the value of a datetime-local input, in the browser's zone. */
function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function tomorrowMidnight(): Date {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(0, 0, 0, 0);
  return d;
}

const splitList = (s: string) => [...new Set(s.split(/[\n,;\t]+/).map((x) => x.trim()).filter(Boolean))];

interface Form {
  id: string | null;
  name: string;
  start: string;
  hours: string;
  percentOff: string;
  rounding: string;
  shopify: boolean;
  sitoo: boolean;
  skus: string;
  collectionIds: string[];
  vendors: string;
  productTypes: string;
  tags: string;
  tagsAdd: string;
  tagsRemove: string;
}

function emptyForm(): Form {
  return {
    id: null,
    name: "",
    start: toLocalInput(tomorrowMidnight()),
    hours: "24",
    percentOff: "30",
    rounding: "10",
    shopify: true,
    sitoo: true,
    skus: "",
    collectionIds: [],
    vendors: "",
    productTypes: "",
    tags: "",
    tagsAdd: "flash_sale",
    tagsRemove: "",
  };
}

function formFromSale(s: Sale): Form {
  const start = new Date(s.startsAt);
  const hours = (new Date(s.endsAt).getTime() - start.getTime()) / 3_600_000;
  return {
    id: s.id,
    name: s.name,
    start: toLocalInput(start),
    hours: String(Math.round(hours * 100) / 100),
    percentOff: String(s.percentOff),
    rounding: String(s.rounding),
    shopify: s.channels.includes("SHOPIFY"),
    sitoo: s.channels.includes("SITOO"),
    skus: s.selection.skus.join("\n"),
    collectionIds: s.selection.collectionIds,
    vendors: s.selection.vendors.join(", "),
    productTypes: s.selection.productTypes.join(", "),
    tags: s.selection.tags.join(", "),
    tagsAdd: s.tagsAdd.join(", "),
    tagsRemove: s.tagsRemove.join(", "),
  };
}

function bodyFromForm(f: Form) {
  const startsAt = new Date(f.start);
  const endsAt = new Date(startsAt.getTime() + (Number(f.hours) || 0) * 3_600_000);
  return {
    id: f.id,
    name: f.name,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    percentOff: Number(f.percentOff),
    rounding: Number(f.rounding),
    channels: [f.shopify && "SHOPIFY", f.sitoo && "SITOO"].filter(Boolean),
    selection: {
      skus: splitList(f.skus),
      collectionIds: f.collectionIds,
      vendors: splitList(f.vendors),
      productTypes: splitList(f.productTypes),
      tags: splitList(f.tags),
    },
    tagsAdd: splitList(f.tagsAdd),
    tagsRemove: splitList(f.tagsRemove),
  };
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body as T;
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function FlashSalesPage() {
  const qc = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const { data, isLoading } = useQuery<{ sales: Sale[] }>({
    queryKey: ["flash-sales"],
    queryFn: () => api("/api/flash-sales"),
    refetchInterval: 30_000,
  });
  const sales = useMemo(() => data?.sales ?? [], [data]);
  const selected = sales.find((s) => s.id === selectedId) ?? null;

  const byDay = useMemo(() => {
    const m = new Map<string, Sale[]>();
    for (const s of sales) {
      const k = fmtDay(new Date(s.startsAt));
      m.set(k, [...(m.get(k) ?? []), s]);
    }
    return [...m];
  }, [sales]);

  const refresh = () => qc.invalidateQueries({ queryKey: ["flash-sales"] });
  const editable = creating || (selected && ["DRAFT", "SCHEDULED"].includes(selected.state));

  return (
    <>
      <PageHeader
        eyebrow="Shopify + Sitoo · live store and tills"
        title="Flash sales"
        actions={
          <Button
            onClick={() => {
              setCreating(true);
              setSelectedId(null);
            }}
          >
            New flash sale
          </Button>
        }
      >
        <p className="max-w-3xl text-body text-muted-foreground">
          A percentage off a set of products for a window — 24 hours unless you change it. At the start, Shopify gets the sale
          price with the old one struck through, plus any tags; the stores get a Sitoo price list switched on by a voucher. At the
          end, everything is put back as it was. Sales start and end on their own, checked every five minutes.
        </p>
      </PageHeader>

      <div className="grid gap-4 px-8 py-6 lg:grid-cols-[minmax(280px,360px)_1fr]">
        <Panel title="Calendar" flush>
          {isLoading && <p className="p-5 text-body text-muted-foreground">Loading…</p>}
          {!isLoading && !sales.length && <p className="p-5 text-body text-muted-foreground">No flash sales yet.</p>}
          {byDay.map(([day, list]) => (
            <div key={day}>
              <div className={cn(gridHead, "static px-5 py-2")}>{day}</div>
              {list.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(s.id);
                    setCreating(false);
                  }}
                  className={cn(gridRow, s.id === selectedId && gridRowSelected, "flex w-full flex-col items-start gap-1 px-5 py-3 text-left")}
                >
                  <span className="flex w-full items-center justify-between gap-2">
                    <span className="truncate text-body">{s.name}</span>
                    <StatusBadge {...STATE_BADGE[s.state]} />
                  </span>
                  <span className="text-fine text-muted-foreground">
                    −{s.percentOff}% · {fmtTime(new Date(s.startsAt))}–{fmtWhen(new Date(s.endsAt))} ·{" "}
                    {s.channels.map((c) => (c === "SHOPIFY" ? "Online" : "Stores")).join(" + ")}
                  </span>
                </button>
              ))}
            </div>
          ))}
        </Panel>

        <div className="min-w-0">
          {editable ? (
            <SaleEditor
              key={selected?.id ?? "new"}
              sale={creating ? null : selected}
              onSaved={(id) => {
                refresh();
                setCreating(false);
                setSelectedId(id);
              }}
              onDeleted={() => {
                refresh();
                setSelectedId(null);
              }}
            />
          ) : selected ? (
            <SaleResults key={selected.id} sale={selected} onChanged={refresh} />
          ) : (
            <Panel>
              <p className="text-body text-muted-foreground">Pick a sale from the calendar, or create a new one.</p>
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Editor (draft / scheduled)
// ---------------------------------------------------------------------------

function SaleEditor({ sale, onSaved, onDeleted }: { sale: Sale | null; onSaved: (id: string) => void; onDeleted: () => void }) {
  const [form, setForm] = useState<Form>(() => (sale ? formFromSale(sale) : emptyForm()));
  const [busy, setBusy] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ plan: FlashPlan; overlapping: { id: string; name: string }[] } | null>(null);
  const [stockOpen, setStockOpen] = useState(false);
  const { collections } = useCollections();

  const set = <K extends keyof Form>(k: K, v: Form[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setPreview(null);
  };

  const collectionTitles = useMemo(() => collections.map((c) => c.title), [collections]);
  const idByTitle = useMemo(() => new Map(collections.map((c) => [c.title, c.id])), [collections]);
  const titleById = useMemo(() => new Map(collections.map((c) => [c.id, c.title])), [collections]);
  const selectedSkus = useMemo(() => new Set(splitList(form.skus).map((s) => s.toUpperCase())), [form.skus]);

  const start = new Date(form.start);
  const end = new Date(start.getTime() + (Number(form.hours) || 0) * 3_600_000);

  // Suggest a name from the date and discount until one is typed.
  const [nameTouched, setNameTouched] = useState(!!sale);
  useEffect(() => {
    if (nameTouched || Number.isNaN(start.getTime())) return;
    setForm((f) => ({ ...f, name: `${start.toLocaleDateString("nb-NO", { day: "2-digit", month: "2-digit" })} −${f.percentOff}%` }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.start, form.percentOff, nameTouched]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const save = (schedule: boolean) =>
    run(schedule ? "schedule" : "save", async () => {
      const body = bodyFromForm(form);
      let id = form.id;
      if (id) {
        await api(`/api/flash-sales/${id}`, { method: "PUT", body: JSON.stringify(body) });
        if (schedule && sale?.state === "DRAFT") await api(`/api/flash-sales/${id}`, { method: "POST", body: JSON.stringify({ action: "schedule" }) });
        if (!schedule && sale?.state === "SCHEDULED") await api(`/api/flash-sales/${id}`, { method: "POST", body: JSON.stringify({ action: "unschedule" }) });
      } else {
        const r = await api<{ sale: Sale }>("/api/flash-sales", { method: "POST", body: JSON.stringify({ ...body, schedule }) });
        id = r.sale.id;
      }
      toast.success(schedule ? "Scheduled" : "Saved as draft");
      onSaved(id!);
    });

  const doPreview = () =>
    run("preview", async () => {
      setPreview(await api("/api/flash-sales/preview", { method: "POST", body: JSON.stringify(bodyFromForm(form)) }));
    });

  const startNow = () =>
    run("start", async () => {
      if (!confirm("Start this sale now? Prices change online and in the stores immediately.")) return;
      const body = bodyFromForm(form);
      let id = form.id;
      if (id) await api(`/api/flash-sales/${id}`, { method: "PUT", body: JSON.stringify(body) });
      else id = (await api<{ sale: Sale }>("/api/flash-sales", { method: "POST", body: JSON.stringify(body) })).sale.id;
      const r = await api<{ result: string }>(`/api/flash-sales/${id}`, { method: "POST", body: JSON.stringify({ action: "start" }) });
      toast.success(`Start: ${r.result}`);
      onSaved(id!);
    });

  return (
    <Panel
      title={sale ? sale.name : "New flash sale"}
      description={sale ? `${STATE_BADGE[sale.state].label} · ${fmtWhen(new Date(sale.startsAt))} → ${fmtWhen(new Date(sale.endsAt))}` : undefined}
      actions={sale && <StatusBadge {...STATE_BADGE[sale.state]} />}
    >
      <div className="flex flex-col gap-6">
        {/* When and how much */}
        <div className="grid gap-4 md:grid-cols-4">
          <Field label="Name" className="md:col-span-4">
            <Input
              value={form.name}
              onChange={(e) => {
                setNameTouched(true);
                set("name", e.target.value);
              }}
            />
          </Field>
          <Field label="Starts">
            <Input type="datetime-local" value={form.start} onChange={(e) => set("start", e.target.value)} />
          </Field>
          <Field label="Hours" hint={Number.isNaN(end.getTime()) ? "" : `Ends ${fmtWhen(end)}`}>
            <Input inputMode="decimal" value={form.hours} onChange={(e) => set("hours", e.target.value)} />
          </Field>
          <Field label="Percent off">
            <Input inputMode="numeric" value={form.percentOff} onChange={(e) => set("percentOff", e.target.value)} />
          </Field>
          <Field label="Round to nearest" hint="1049.30 → 1050 at 10 kr">
            <select
              className="h-10 w-full border border-line bg-paper px-3 text-body"
              value={form.rounding}
              onChange={(e) => set("rounding", e.target.value)}
            >
              {["1", "5", "10", "50", "100"].map((r) => (
                <option key={r} value={r}>
                  {r} kr
                </option>
              ))}
            </select>
          </Field>
        </div>

        <div className="flex flex-wrap gap-6">
          <label className="flex items-center gap-2 text-body">
            <Checkbox checked={form.shopify} onCheckedChange={(v) => set("shopify", v === true)} /> Online (Shopify)
          </label>
          <label className="flex items-center gap-2 text-body">
            <Checkbox checked={form.sitoo} onCheckedChange={(v) => set("sitoo", v === true)} /> Stores (Sitoo)
          </label>
        </div>

        {/* What */}
        <div className="flex flex-col gap-4 border-t border-line pt-5">
          <div className="flex items-center justify-between gap-4">
            <h3 className="text-meta uppercase text-muted-foreground">Products — any of these</h3>
            <Button variant="outline" size="sm" onClick={() => setStockOpen(true)}>
              High stock…
            </Button>
          </div>
          <Field label="SKUs" hint="Colourway SKUs, one per line or pasted from a sheet. Online a whole product goes on sale; a size SKU brings its product. In the stores every size of it is listed.">
            <Textarea rows={5} className="font-mono" value={form.skus} onChange={(e) => set("skus", e.target.value)} />
          </Field>
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Collections">
              <MultiSelect
                options={collectionTitles}
                selected={form.collectionIds.map((id) => titleById.get(id) ?? id)}
                onChange={(titles) => set("collectionIds", titles.map((t) => idByTitle.get(t) ?? t))}
                placeholder="Shopify collections"
              />
            </Field>
            <Field label="Brands (vendor)" hint="Comma-separated">
              <Input value={form.vendors} onChange={(e) => set("vendors", e.target.value)} />
            </Field>
            <Field label="Product types" hint="Comma-separated">
              <Input value={form.productTypes} onChange={(e) => set("productTypes", e.target.value)} />
            </Field>
            <Field label="Products tagged" hint="Comma-separated">
              <Input value={form.tags} onChange={(e) => set("tags", e.target.value)} />
            </Field>
          </div>
        </div>

        {/* Tags */}
        <div className="grid gap-4 border-t border-line pt-5 md:grid-cols-2">
          <Field label="Add tags during the sale" hint="Online only. Removed again at the end.">
            <Input value={form.tagsAdd} onChange={(e) => set("tagsAdd", e.target.value)} />
          </Field>
          <Field label="Remove tags during the sale" hint="Put back at the end.">
            <Input value={form.tagsRemove} onChange={(e) => set("tagsRemove", e.target.value)} />
          </Field>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-line pt-5">
          <Button variant="outline" onClick={doPreview} disabled={!!busy}>
            {busy === "preview" ? "Reading Shopify and Sitoo…" : "Preview"}
          </Button>
          <Button variant="outline" onClick={() => save(false)} disabled={!!busy}>
            Save draft
          </Button>
          <Button onClick={() => save(true)} disabled={!!busy}>
            {sale?.state === "SCHEDULED" ? "Save" : "Schedule"}
          </Button>
          <span className="flex-1" />
          <Button variant="ghost" onClick={startNow} disabled={!!busy}>
            Start now
          </Button>
          {sale && (
            <Button
              variant="ghost"
              disabled={!!busy}
              onClick={() =>
                run("delete", async () => {
                  if (sale.state === "SCHEDULED") await api(`/api/flash-sales/${sale.id}`, { method: "POST", body: JSON.stringify({ action: "cancel" }) });
                  else await api(`/api/flash-sales/${sale.id}`, { method: "DELETE" });
                  toast.success(sale.state === "SCHEDULED" ? "Cancelled" : "Deleted");
                  onDeleted();
                })
              }
            >
              {sale.state === "SCHEDULED" ? "Cancel sale" : "Delete"}
            </Button>
          )}
        </div>

        {preview && <PreviewTable plan={preview.plan} overlapping={preview.overlapping} />}
      </div>

      <StockDrawer
        open={stockOpen}
        onOpenChange={setStockOpen}
        alreadySelected={selectedSkus}
        onAdd={(skus) => set("skus", [...splitList(form.skus), ...skus.filter((s) => !selectedSkus.has(s.toUpperCase()))].join("\n"))}
      />
    </Panel>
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

function PreviewTable({ plan, overlapping }: { plan: FlashPlan; overlapping: { id: string; name: string }[] }) {
  const t = plan.totals;
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-5">
      <p className="text-body">
        {t.products} product(s): {t.onlineApply} marked down online, {t.onlineSkip} skipped online, {t.sitooSkus} store SKU(s)
        {t.storeOnly ? `, ${t.storeOnly} in the stores only` : ""}. Prices are read now; the sale re-reads them when it starts.
      </p>
      {!!overlapping.length && (
        <Notice title="Overlaps another sale">
          {overlapping.map((o) => o.name).join(", ")} runs at the same time. A product in both is marked down online by whichever
          starts first; in the stores the lower price wins.
        </Notice>
      )}
      {!!plan.unknownSkus.length && (
        <Notice title={`${plan.unknownSkus.length} SKU(s) not found`}>{plan.unknownSkus.slice(0, 30).join(", ")}</Notice>
      )}
      <div className="max-h-[480px] overflow-y-auto border border-line">
        <div className={cn(gridHead, "flex gap-3 px-3 py-2")}>
          <span className="flex-1">Product</span>
          <span className={cn(gridNumeric, "w-32")}>Online</span>
          <span className={cn(gridNumeric, "w-32")}>Stores</span>
        </div>
        {plan.products.map((p) => {
          const v = p.variants.find((x) => x.salePrice != null) ?? p.variants[0];
          const sv = p.variants.find((x) => x.sitooSalePrice != null);
          return (
            <div key={p.groupKey} className={cn(gridRow, "flex gap-3 px-3 py-2")}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-body">{p.title}</span>
                {!!p.notes.length && <span className="text-fine text-muted-foreground">{p.notes.join(" · ")}</span>}
              </span>
              <span className={cn(gridNumeric, "w-32 text-body")}>
                {p.online === "apply" && v ? `${kr(v.origPrice)} → ${kr(v.salePrice)}` : p.online === "skip" ? "skipped" : "—"}
              </span>
              <span className={cn(gridNumeric, "w-32 text-body")}>{sv ? `${kr(sv.sitooPrice)} → ${kr(sv.sitooSalePrice)}` : "—"}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Results (started / live / ended)
// ---------------------------------------------------------------------------

function SaleResults({ sale, onChanged }: { sale: Sale; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const { data, refetch } = useQuery<{ sale: SaleDetail }>({
    queryKey: ["flash-sale", sale.id, sale.state],
    queryFn: () => api(`/api/flash-sales/${sale.id}`),
    refetchInterval: ["STARTING", "ENDING"].includes(sale.state) ? 10_000 : false,
  });
  const detail = data?.sale;

  const act = async (action: string, ask: string) => {
    if (!confirm(ask)) return;
    setBusy(true);
    try {
      const r = await api<{ result: string }>(`/api/flash-sales/${sale.id}`, { method: "POST", body: JSON.stringify({ action }) });
      toast.success(r.result);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      onChanged();
      refetch();
    }
  };

  return (
    <Panel
      title={sale.name}
      description={`−${sale.percentOff}% · ${fmtWhen(new Date(sale.startsAt))} → ${fmtWhen(new Date(sale.endsAt))}`}
      actions={
        <>
          <StatusBadge {...STATE_BADGE[sale.state]} />
          {["LIVE", "STARTING"].includes(sale.state) && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => act("end", "End this sale now and put every price back?")}>
              End now
            </Button>
          )}
          {sale.state === "ENDING" && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => act("end", "Carry on ending this sale now?")}>
              Continue ending
            </Button>
          )}
          {sale.state === "STARTING" && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => act("start", "Carry on starting this sale now?")}>
              Continue starting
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
        {detail && (
          <div className="max-h-[640px] overflow-y-auto border border-line">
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
