// Creating a size system, and giving a brand with none its default, for Loom's
// Buying planner (an agent buying a new brand's season).
//
//   POST size-systems                       { dry_run, loom_key?, name, kind?, note?, sizes[], brand? }
//   POST size-systems/{id}/default-for-brand { dry_run, loom_key?, brand }
//   (both size-systems:write)
//
// Both are additive, so they cannot hurt a variant that already exists — the
// same line size-systems.ts draws for add and reorder:
//
//   create   a NEW system no brand points at yet. Tokens are derived the way
//            the catalogue derives them (sizeSkuToken), never sent; labels and
//            tokens are unique within it; the name is unique in Origio.
//   default  only for a brand with NO default system. A brand's existing
//            default decides which sizes colorway-sizes accepts for every one of
//            its colourways, so moving it stays in Origio, as do renames,
//            retiring, kind changes and archiving.
//
// `brand` is matched like /brands matches it (loom_brand_id, then name, through
// merges). A create with a brand that already has another default is refused
// before anything is written: nothing is half done.
import { prisma } from "@/lib/db";
import { sizeSkuToken } from "@/lib/master/sku";
import { deriveSizeLabel } from "@/lib/master/size-systems";
import { sizeKey } from "./colorway-sizes";
import { matchBrand, type BrandRow } from "./brand-rules";
import { PartnerRequestError } from "./external-products";
import { prismaSizeSystemsStore, systemView, type SystemEntry, type SystemRow, type SystemView } from "./size-systems";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export type SystemKind = "ONE_D" | "TWO_D" | "ONE_SIZE";
const KINDS: SystemKind[] = ["ONE_D", "TWO_D", "ONE_SIZE"];
const MAX_SIZES = 200;

export interface BrandRef {
  loom_brand_id?: string | null;
  name: string;
}

export interface CreateInput {
  dryRun: boolean;
  name: string;
  kind: SystemKind;
  note: string | null;
  sizes: Array<{ label: string | null; dim1: string; dim2: string | null }>;
  brand: BrandRef | null;
}

export interface BrandInfo {
  id: string;
  name: string;
  defaultSizeSystemId: string | null;
  defaultSizeSystemName: string | null;
}

export interface CreateResult {
  ok: boolean;
  system?: SystemView;
  /** The brand it became the default of, when one was sent. */
  brand?: { name: string; default_set: boolean };
  warnings: string[];
  error?: string;
  /** On a name clash: the system that already has the name, to use instead. */
  existing?: { id: string; name: string };
}

export interface DefaultResult {
  ok: boolean;
  system?: { id: string; name: string };
  brand?: { name: string; default_set: boolean };
  noop?: boolean;
  warnings: string[];
  error?: string;
}

export interface SizeSystemCreateStore {
  systemByName(name: string): Promise<{ id: string; name: string } | null>;
  system(id: string): Promise<SystemRow | null>;
  brand(ref: BrandRef): Promise<BrandInfo | { error: string }>;
  /** Distinct size labels the brand's variants hold. */
  brandSizes(brandId: string): Promise<string[]>;
  labelsInUse(system: SystemRow, labels: string[]): Promise<Set<string>>;
  /** Create the system and, with brandId, make it that brand's default — false, and
   *  nothing written, if the brand got a default meanwhile. */
  create(
    row: { name: string; kind: SystemKind; note: string | null; entries: Omit<SystemEntry, "id" | "archived">[] },
    brandId: string | null
  ): Promise<{ id: string } | false>;
  /** Make it the brand's default — false, nothing written, if it has one meanwhile. */
  setDefault(brandId: string, systemId: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Parsing — malformed bodies are 400s
// ---------------------------------------------------------------------------

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

export function parseBrandRef(raw: unknown, where = "brand"): BrandRef {
  if (typeof raw === "string" && raw.trim()) return { name: raw.trim() };
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new PartnerRequestError(`${where} must be a name or { loom_brand_id?, name }`);
  const name = str(o.name);
  if (!name) throw new PartnerRequestError(`${where}.name is required`);
  if (o.loom_brand_id != null && typeof o.loom_brand_id !== "string")
    throw new PartnerRequestError(`${where}.loom_brand_id must be a string`);
  return { name, loom_brand_id: (o.loom_brand_id as string | undefined)?.trim() || null };
}

export function parseCreate(body: Record<string, unknown>): CreateInput {
  const name = str(body.name);
  if (!name) throw new PartnerRequestError("name is required");
  if (name.length > 80) throw new PartnerRequestError("name is longer than 80 characters");
  const kindRaw = body.kind == null ? "ONE_D" : str(body.kind).toUpperCase();
  if (!KINDS.includes(kindRaw as SystemKind)) throw new PartnerRequestError(`kind must be one of ${KINDS.join(", ")}`);
  const kind = kindRaw as SystemKind;
  if (body.note != null && typeof body.note !== "string") throw new PartnerRequestError("note must be a string");
  const note = (body.note as string | undefined)?.trim().slice(0, 500) || null;

  let sizes: CreateInput["sizes"] = [];
  if (kind === "ONE_SIZE") {
    if (Array.isArray(body.sizes) && body.sizes.length > 1)
      throw new PartnerRequestError("a ONE_SIZE system holds exactly one size; leave sizes out");
  } else {
    if (!Array.isArray(body.sizes) || !body.sizes.length) throw new PartnerRequestError("sizes must be a non-empty array");
    if (body.sizes.length > MAX_SIZES) throw new PartnerRequestError(`at most ${MAX_SIZES} sizes`);
    sizes = body.sizes.map((s, i) => {
      if (typeof s === "string" || typeof s === "number") {
        const label = str(s);
        if (!label) throw new PartnerRequestError(`sizes[${i}] is empty`);
        return { label, dim1: label, dim2: null };
      }
      const o = s as Record<string, unknown> | null;
      if (!o || typeof o !== "object") throw new PartnerRequestError(`sizes[${i}] must be a label or { label?, dim1?, dim2? }`);
      for (const f of ["label", "dim1", "dim2", "token", "sku_token"])
        if (o[f] != null && typeof o[f] !== "string" && typeof o[f] !== "number")
          throw new PartnerRequestError(`sizes[${i}].${f} must be a string`);
      if (o.token != null || o.sku_token != null)
        throw new PartnerRequestError(`sizes[${i}]: the SKU token is derived by Origio, never sent`);
      const label = str(o.label) || null;
      const dim1 = str(o.dim1) || label || "";
      if (!dim1) throw new PartnerRequestError(`sizes[${i}] needs a label or dim1`);
      return { label, dim1, dim2: str(o.dim2) || null };
    });
  }
  return {
    dryRun: body.dry_run !== false,
    name,
    kind,
    note,
    sizes,
    brand: body.brand == null ? null : parseBrandRef(body.brand),
  };
}

// ---------------------------------------------------------------------------
// The planner — no database
// ---------------------------------------------------------------------------

export type CreatePlan =
  | { ok: false; error: string }
  | { ok: true; entries: Omit<SystemEntry, "id" | "archived">[] };

/** The entries a create would write, with every rule the catalogue holds. */
export function planCreate(input: Pick<CreateInput, "name" | "kind" | "sizes">): CreatePlan {
  if (input.kind === "ONE_SIZE") return { ok: true, entries: [{ sizeLabel: "One size", dim1: "OS", dim2: null, skuToken: "OS" }] };
  const twoD = input.kind === "TWO_D";
  const entries: Omit<SystemEntry, "id" | "archived">[] = [];
  const byKey = new Map<string, string>();
  const byToken = new Map<string, string>();
  for (const s of input.sizes) {
    const dim1 = s.dim1.trim();
    const dim2 = s.dim2?.trim() || null;
    if (twoD && !dim2) return { ok: false, error: `${input.name} is sized waist × length; ${s.label ?? dim1} needs dim1 (waist) and dim2 (length)` };
    if (!twoD && dim2) return { ok: false, error: `${input.name} has one dimension; ${s.label ?? dim1} cannot have a dim2` };
    const sizeLabel = deriveSizeLabel({ sizeLabel: s.label ?? undefined, dim1, dim2 });
    if (sizeLabel.length > 20) return { ok: false, error: `size ${sizeLabel} is longer than 20 characters` };
    const key = sizeKey(sizeLabel);
    if (byKey.has(key)) return { ok: false, error: `${sizeLabel} is listed twice (as ${byKey.get(key)} too)` };
    const skuToken = sizeSkuToken({ dim1, dim2 }).toUpperCase();
    if (byToken.has(skuToken)) return { ok: false, error: `${sizeLabel} would take the SKU token ${skuToken}, which ${byToken.get(skuToken)} already has` };
    byKey.set(key, sizeLabel);
    byToken.set(skuToken, sizeLabel);
    entries.push({ sizeLabel, dim1, dim2, skuToken });
  }
  return { ok: true, entries };
}

/** Why this brand cannot take systemId as its default, or null (null + noop when it has it). */
export function defaultRefusal(brand: BrandInfo, systemId: string | null): string | null {
  if (!brand.defaultSizeSystemId || brand.defaultSizeSystemId === systemId) return null;
  return (
    `${brand.name} already defaults to ${brand.defaultSizeSystemName ?? brand.defaultSizeSystemId}. ` +
    "Changing a brand's default size system is done in Origio: it decides which sizes every one of its colourways accepts"
  );
}

/** Sizes the brand's variants hold that the system lacks, for a warning. */
function sizesOutside(held: string[], labels: string[]): string[] {
  const have = new Set(labels.map(sizeKey));
  return [...new Set(held.filter((l) => !have.has(sizeKey(l))))];
}

// ---------------------------------------------------------------------------
// The calls
// ---------------------------------------------------------------------------

export async function createPartnerSizeSystem(
  body: Record<string, unknown>,
  store: SizeSystemCreateStore = prismaSizeSystemCreateStore
): Promise<CreateResult & { dryRun: boolean }> {
  const input = parseCreate(body);
  const { dryRun } = input;
  const refuse = (error: string, extra: Partial<CreateResult> = {}) => ({ ok: false, dryRun, warnings: [], error, ...extra });

  const clash = await store.systemByName(input.name);
  if (clash) return refuse(`Origio already has a size system called ${clash.name}; use it (id ${clash.id})`, { existing: clash });
  const plan = planCreate(input);
  if (!plan.ok) return refuse(plan.error);

  const warnings: string[] = [];
  let brand: BrandInfo | null = null;
  if (input.brand) {
    const b = await store.brand(input.brand);
    if ("error" in b) return refuse(b.error);
    const why = defaultRefusal(b, null);
    if (why) return refuse(why);
    brand = b;
    const outside = sizesOutside(await store.brandSizes(b.id), plan.entries.map((e) => e.sizeLabel));
    if (outside.length)
      warnings.push(`${b.name}'s existing variants also hold ${outside.slice(0, 12).join(", ")}${outside.length > 12 ? "…" : ""}, which this system lacks`);
  }

  const row = (id: string): SystemRow => ({
    id,
    name: input.name,
    kind: input.kind,
    archived: false,
    brands: brand ? [brand.name] : [],
    entries: plan.entries.map((e, i) => ({ ...e, id: dryRun ? null : `e${i}`, archived: false })),
  });

  if (dryRun) {
    const draft = row("(new)");
    const inUse = await store.labelsInUse({ ...draft, brands: [] }, plan.entries.map((e) => e.sizeLabel));
    return { ok: true, dryRun, system: systemView(draft, inUse, null), ...(brand ? { brand: { name: brand.name, default_set: true } } : {}), warnings };
  }

  const made = await store.create({ name: input.name, kind: input.kind, note: input.note, entries: plan.entries }, brand?.id ?? null);
  if (!made) return refuse(`${brand?.name ?? "The brand"} got a default size system in Origio while this ran; nothing was saved, send it again`);
  const after = (await store.system(made.id)) ?? row(made.id);
  const inUse = await store.labelsInUse(after, after.entries.map((e) => e.sizeLabel));
  return { ok: true, dryRun, system: systemView(after, inUse, null), ...(brand ? { brand: { name: brand.name, default_set: true } } : {}), warnings };
}

export async function setPartnerBrandDefault(
  systemId: string,
  body: Record<string, unknown>,
  store: SizeSystemCreateStore = prismaSizeSystemCreateStore
): Promise<DefaultResult & { dryRun: boolean }> {
  const dryRun = body.dry_run !== false;
  if (body.brand == null) throw new PartnerRequestError("brand is required");
  const ref = parseBrandRef(body.brand);
  const refuse = (error: string) => ({ ok: false, dryRun, warnings: [], error });

  const system = await store.system(systemId);
  if (!system) return refuse(`Origio has no size system ${systemId}`);
  if (system.archived) return refuse(`${system.name} is archived in Origio`);
  const brand = await store.brand(ref);
  if ("error" in brand) return refuse(brand.error);
  const why = defaultRefusal(brand, system.id);
  if (why) return refuse(why);
  const sys = { id: system.id, name: system.name };
  if (brand.defaultSizeSystemId === system.id)
    return { ok: true, dryRun, system: sys, brand: { name: brand.name, default_set: false }, noop: true, warnings: [] };

  const warnings: string[] = [];
  const outside = sizesOutside(await store.brandSizes(brand.id), system.entries.filter((e) => !e.archived).map((e) => e.sizeLabel));
  if (outside.length)
    warnings.push(`${brand.name}'s existing variants also hold ${outside.slice(0, 12).join(", ")}${outside.length > 12 ? "…" : ""}, which ${system.name} lacks`);
  if (system.brands.length) warnings.push(`${system.name} is also the default of ${system.brands.join(", ")}; an edit to it reaches all of them`);

  if (!dryRun && !(await store.setDefault(brand.id, system.id)))
    return refuse(`${brand.name} got a default size system in Origio while this ran; nothing was saved`);
  return { ok: true, dryRun, system: sys, brand: { name: brand.name, default_set: true }, warnings };
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

/** Set the default only where the brand has none: update a template without one, or
 *  create the template. False when the brand has a default (set meanwhile). */
async function claimDefault(
  tx: Pick<typeof prisma, "brandTemplate">,
  brandId: string,
  systemId: string
): Promise<boolean> {
  const r = await tx.brandTemplate.updateMany({ where: { brandId, defaultSizeSystemId: null }, data: { defaultSizeSystemId: systemId } });
  if (r.count) return true;
  const t = await tx.brandTemplate.findUnique({ where: { brandId }, select: { defaultSizeSystemId: true } });
  if (t) return t.defaultSizeSystemId === systemId;
  await tx.brandTemplate.create({ data: { brandId, defaultSizeSystemId: systemId } });
  return true;
}

class LostRace extends Error {}

export const prismaSizeSystemCreateStore: SizeSystemCreateStore = {
  async systemByName(name) {
    return prisma.sizeSystem.findFirst({ where: { name: { equals: name, mode: "insensitive" } }, select: { id: true, name: true } });
  },

  system: (id) => prismaSizeSystemsStore.system(id),
  labelsInUse: (system, labels) => prismaSizeSystemsStore.labelsInUse(system, labels),

  async brand(ref) {
    const all: BrandRow[] = await prisma.brand.findMany({
      select: { id: true, name: true, isLivid: true, skuToken: true, loomBrandId: true, archived: true, mergedIntoId: true },
    });
    const m = matchBrand(ref, all);
    if (m.kind === "refuse") return { error: m.error };
    if (m.kind === "none") return { error: `Origio has no brand "${ref.name}"` };
    if (m.brand.isLivid) return { error: `${m.brand.name} is a Livid brand; its size systems are set in Origio` };
    const row = await prisma.brand.findUnique({
      where: { id: m.brand.id },
      select: { id: true, name: true, template: { select: { defaultSizeSystemId: true, defaultSizeSystem: { select: { name: true } } } } },
    });
    if (!row) return { error: `Origio has no brand "${ref.name}"` };
    return {
      id: row.id,
      name: row.name,
      defaultSizeSystemId: row.template?.defaultSizeSystemId ?? null,
      defaultSizeSystemName: row.template?.defaultSizeSystem?.name ?? null,
    };
  },

  async brandSizes(brandId) {
    const rows = await prisma.variant.findMany({
      where: { colorway: { brandId } },
      distinct: ["sizeLabel"],
      select: { sizeLabel: true },
    });
    return rows.map((r) => r.sizeLabel);
  },

  async create(row, brandId) {
    try {
      return await prisma.$transaction(async (tx) => {
        const created = await tx.sizeSystem.create({
          data: {
            name: row.name,
            kind: row.kind,
            note: row.note,
            entries: { create: row.entries.map((e, i) => ({ ...e, position: i })) },
          },
          select: { id: true },
        });
        if (brandId && !(await claimDefault(tx, brandId, created.id))) throw new LostRace();
        return created;
      });
    } catch (e) {
      if (e instanceof LostRace) return false;
      throw e;
    }
  },

  async setDefault(brandId, systemId) {
    return prisma.$transaction((tx) => claimDefault(tx, brandId, systemId));
  },
};
