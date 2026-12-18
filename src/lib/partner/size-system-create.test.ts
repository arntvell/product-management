// Run: ORIGO_POSTGRES_PRISMA_URL=postgresql://nobody@127.0.0.1:1/none npx tsx --test src/lib/partner/size-system-create.test.ts
// (lib/db.ts insists on a URL at import; this one is never reached.)
// No database: the only one there is, is production. The calls run against an
// in-memory store.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createPartnerSizeSystem,
  parseCreate,
  planCreate,
  setPartnerBrandDefault,
  type BrandInfo,
  type SizeSystemCreateStore,
} from "./size-system-create";
import { PartnerRequestError } from "./external-products";
import type { SystemRow } from "./size-systems";

const euShoes = (): SystemRow => ({
  id: "eu",
  name: "EU Shoes",
  kind: "ONE_D",
  archived: false,
  brands: ["Converse"],
  entries: ["39", "40", "41"].map((l, i) => ({ id: `e${i}`, sizeLabel: l, dim1: l, dim2: null, skuToken: l, archived: false })),
});

function fakeStore(opts: { brands?: BrandInfo[]; brandSizes?: string[]; loseRace?: boolean } = {}) {
  const systems: SystemRow[] = [euShoes()];
  const brands = opts.brands ?? [
    { id: "b-keen", name: "Keen", defaultSizeSystemId: null, defaultSizeSystemName: null },
    { id: "b-conv", name: "Converse", defaultSizeSystemId: "eu", defaultSizeSystemName: "EU Shoes" },
  ];
  const writes: { created: string[]; defaults: Array<[string, string]> } = { created: [], defaults: [] };
  const store: SizeSystemCreateStore = {
    async systemByName(name) {
      const s = systems.find((x) => x.name.toLowerCase() === name.toLowerCase());
      return s ? { id: s.id, name: s.name } : null;
    },
    async system(id) {
      const s = systems.find((x) => x.id === id);
      return s ? structuredClone(s) : null;
    },
    async brand(ref) {
      return brands.find((b) => b.name === ref.name || b.id === ref.loom_brand_id) ?? { error: `Origio has no brand "${ref.name}"` };
    },
    async brandSizes() {
      return opts.brandSizes ?? [];
    },
    async labelsInUse() {
      return new Set();
    },
    async create(row, brandId) {
      if (opts.loseRace && brandId) return false;
      const id = `s${systems.length}`;
      const b = brands.find((x) => x.id === brandId);
      systems.push({ id, name: row.name, kind: row.kind, archived: false, brands: b ? [b.name] : [], entries: row.entries.map((e, i) => ({ ...e, id: `n${i}`, archived: false })) });
      writes.created.push(row.name);
      if (b) {
        b.defaultSizeSystemId = id;
        writes.defaults.push([b.name, id]);
      }
      return { id };
    },
    async setDefault(brandId, systemId) {
      if (opts.loseRace) return false;
      const b = brands.find((x) => x.id === brandId)!;
      b.defaultSizeSystemId = systemId;
      writes.defaults.push([b.name, systemId]);
      const s = systems.find((x) => x.id === systemId)!;
      s.brands.push(b.name);
      return true;
    },
  };
  return { store, writes, systems };
}

test("parseCreate: shapes", () => {
  const p = parseCreate({ name: " US Shoes ", sizes: ["8", 8.5, { label: "9" }, { dim1: "10" }] });
  assert.equal(p.dryRun, true, "dry run unless dry_run: false");
  assert.equal(p.name, "US Shoes");
  assert.equal(p.kind, "ONE_D");
  assert.deepEqual(p.sizes.map((s) => s.dim1), ["8", "8.5", "9", "10"]);
  assert.throws(() => parseCreate({ sizes: ["1"] }), PartnerRequestError);
  assert.throws(() => parseCreate({ name: "X", sizes: [] }), PartnerRequestError);
  assert.throws(() => parseCreate({ name: "X", kind: "THREE_D", sizes: ["1"] }), PartnerRequestError);
  assert.throws(() => parseCreate({ name: "X", sizes: [{ label: "1", token: "ONE" }] }), /derived/);
  assert.doesNotThrow(() => parseCreate({ name: "One", kind: "ONE_SIZE" }));
  assert.throws(() => parseCreate({ name: "X", sizes: ["1"], brand: {} }), PartnerRequestError);
});

test("planCreate: labels, tokens and dimensions", () => {
  const twoD = planCreate({ name: "Jeans", kind: "TWO_D", sizes: [{ label: null, dim1: "30", dim2: "32" }] });
  assert.ok(twoD.ok);
  assert.deepEqual(twoD.entries[0], { sizeLabel: "W30/L32", dim1: "30", dim2: "32", skuToken: "3032" });
  assert.match((planCreate({ name: "Jeans", kind: "TWO_D", sizes: [{ label: null, dim1: "30", dim2: null }] }) as { error: string }).error, /dim2/);
  assert.match((planCreate({ name: "Tops", kind: "ONE_D", sizes: [{ label: "S", dim1: "S", dim2: "x" }] }) as { error: string }).error, /one dimension/);
  // "7,5" and "7.5" are one size.
  assert.match((planCreate({ name: "UK", kind: "ONE_D", sizes: [{ label: "7.5", dim1: "7.5", dim2: null }, { label: "7,5", dim1: "7,5", dim2: null }] }) as { error: string }).error, /twice/);
  // Two labels, one token.
  assert.match((planCreate({ name: "T", kind: "ONE_D", sizes: [{ label: "M", dim1: "M", dim2: null }, { label: "Medium", dim1: "m", dim2: null }] }) as { error: string }).error, /token M/);
  const one = planCreate({ name: "OS", kind: "ONE_SIZE", sizes: [] });
  assert.ok(one.ok);
  assert.equal(one.entries[0].skuToken, "OS");
});

test("create: dry run writes nothing; a real call creates and sets the brand default", async () => {
  const { store, writes } = fakeStore({ brandSizes: ["8", "15"] });
  const dry = await createPartnerSizeSystem({ name: "US Shoes", sizes: ["8", "9"], brand: "Keen" }, store);
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.system?.display_order, ["8", "9"]);
  assert.deepEqual(dry.brand, { name: "Keen", default_set: true });
  assert.match(dry.warnings.join(), /15/, "names the brand's sizes the system lacks");
  assert.equal(writes.created.length, 0);

  const real = await createPartnerSizeSystem({ dry_run: false, name: "US Shoes", sizes: ["8", "9"], brand: { name: "Keen" } }, store);
  assert.equal(real.ok, true);
  assert.deepEqual(writes.created, ["US Shoes"]);
  assert.equal(writes.defaults[0][0], "Keen");
  assert.deepEqual(real.system?.brands, ["Keen"]);
});

test("create: refusals write nothing", async () => {
  const { store, writes } = fakeStore();
  const taken = await createPartnerSizeSystem({ dry_run: false, name: "eu shoes", sizes: ["1"] }, store);
  assert.equal(taken.ok, false);
  assert.deepEqual(taken.existing, { id: "eu", name: "EU Shoes" });
  const hasDefault = await createPartnerSizeSystem({ dry_run: false, name: "New", sizes: ["1"], brand: "Converse" }, store);
  assert.equal(hasDefault.ok, false);
  assert.match(hasDefault.error!, /already defaults to EU Shoes/);
  const unknown = await createPartnerSizeSystem({ dry_run: false, name: "New", sizes: ["1"], brand: "Nobody" }, store);
  assert.match(unknown.error!, /no brand/);
  assert.equal(writes.created.length, 0);
});

test("create: a brand given a default meanwhile is refused, nothing saved", async () => {
  const { store } = fakeStore({ loseRace: true });
  const r = await createPartnerSizeSystem({ dry_run: false, name: "New", sizes: ["1"], brand: "Keen" }, store);
  assert.equal(r.ok, false);
  assert.match(r.error!, /send it again/);
});

test("default-for-brand: only a brand with none; same system is a no-op", async () => {
  const { store, writes } = fakeStore({ brandSizes: ["38", "39"] });
  const dry = await setPartnerBrandDefault("eu", { brand: "Keen" }, store);
  assert.equal(dry.ok, true);
  assert.match(dry.warnings.join(" "), /38/);
  assert.match(dry.warnings.join(" "), /also the default of Converse/);
  assert.equal(writes.defaults.length, 0);

  const real = await setPartnerBrandDefault("eu", { dry_run: false, brand: "Keen" }, store);
  assert.deepEqual(real.brand, { name: "Keen", default_set: true });
  assert.deepEqual(writes.defaults, [["Keen", "eu"]]);

  const again = await setPartnerBrandDefault("eu", { dry_run: false, brand: "Keen" }, store);
  assert.equal(again.noop, true);
  assert.equal(writes.defaults.length, 1);

  const moved = await setPartnerBrandDefault("nope", { dry_run: false, brand: "Keen" }, store);
  assert.match(moved.error!, /no size system/);
  await assert.rejects(() => setPartnerBrandDefault("eu", {}, store), PartnerRequestError);
});

test("default-for-brand: moving a brand off its default stays in Origio", async () => {
  const { store, systems } = fakeStore();
  systems.push({ ...euShoes(), id: "uk", name: "UK Shoes", brands: [] });
  const r = await setPartnerBrandDefault("uk", { dry_run: false, brand: "Converse" }, store);
  assert.equal(r.ok, false);
  assert.match(r.error!, /done in Origio/);
});
