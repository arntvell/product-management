// Sitoo REST client — read for linking, write for identity corrections.
//
// Two things about this API cost time when they are rediscovered:
//
//  - It is site-scoped. The path is /sites/{siteid}/products and siteid is the
//    NUMERIC id (1), not the GUID that GET /sites returns. Using the GUID gives
//    an empty result rather than an error.
//  - Page size goes up to 1000, and paging is start/num rather than a cursor.

/**
 * Which Sitoo to talk to.
 *
 * The sandbox is a SEPARATE ACCOUNT (91624) from production (91622), so its
 * product ids are unrelated. That makes it right for verifying API behaviour and
 * wrong for rehearsing a real write set — a production product id sent to the
 * sandbox addresses some other garment entirely. pushBarcodesToSitoo guards
 * against that by checking the SKU before it writes.
 */
export type SitooTarget = "production" | "sandbox";

export function resolveTarget(target?: SitooTarget): SitooTarget {
  return target ?? (process.env.SITOO_TARGET === "sandbox" ? "sandbox" : "production");
}

function env(target: SitooTarget) {
  const cfg =
    target === "sandbox"
      ? {
          base: process.env.SITOO_SBBASE_URL,
          id: process.env.SITOO_SBAPI_ID,
          key: process.env.SITOO_SBAPI_KEY,
        }
      : {
          base: process.env.SITOO_BASE_URL,
          id: process.env.SITOO_API_ID,
          key: process.env.SITOO_API_KEY,
        };
  if (!cfg.base || !cfg.id || !cfg.key) {
    throw new Error(`Sitoo ${target} credentials are not configured`);
  }
  return {
    base: cfg.base.replace(/\/+$/, ""),
    auth: "Basic " + Buffer.from(`${cfg.id}:${cfg.key}`).toString("base64"),
  };
}

/** Numeric site id. NOT the GUID that GET /sites returns — that yields nothing. */
const SITE = process.env.SITOO_SITE_ID ?? "1";

export interface SitooProduct {
  productid: number;
  sku: string;
  barcode: string | null;
  title: string | null;
  active?: boolean;
  activepos?: boolean;
  variantparentid?: number | null;
  /** Retail price incl. VAT, as Sitoo's string: `[-+]?[0-9]+\.[0-9][0-9]`. */
  moneyprice?: string | null;
  /** The struck-through "original". Left alone by every write here. */
  moneypriceorg?: string | null;
}

async function call<T>(
  path: string,
  init?: RequestInit,
  target?: SitooTarget
): Promise<T> {
  const { base, auth } = env(resolveTarget(target));
  const url = `${base}/sites/${SITE}${path}`;
  // Sitoo allows one request in flight per account and answers a second with
  // `429: Too many connections`. That is a refusal BEFORE any work, so retrying
  // cannot write anything twice — and not retrying is what left Tom Wood's
  // Mario Ring as 13 loose products on 2026-10-08: the create landed, the next
  // call in the same push met a 429 from a parallel push, and the family and
  // the link were never written.
  let res: Response;
  let text: string;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(url, {
      ...init,
      headers: {
        Authorization: auth,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    text = await res.text();
    if (res.status !== 429 || attempt >= 3) break;
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt + Math.random() * 500));
  }
  if (!res.ok) {
    throw new Error(`Sitoo ${init?.method ?? "GET"} ${path} → ${res.status}: ${text.slice(0, 400)}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

/** Every product on the site. 14,714 rows at last count, so ~15 requests. */
export async function listProducts(target?: SitooTarget): Promise<SitooProduct[]> {
  const out: SitooProduct[] = [];
  for (let start = 0; ; start += 1000) {
    const page = await call<{ items: SitooProduct[]; totalcount?: number }>(
      `/products?start=${start}&num=1000`,
      undefined,
      target
    );
    const items = page.items ?? [];
    out.push(...items);
    if (items.length < 1000) break;
  }
  return out;
}

export async function getProduct(
  productId: number,
  target?: SitooTarget
): Promise<SitooProduct> {
  return call<SitooProduct>(`/products/${productId}`, undefined, target);
}

/**
 * Write a barcode.
 *
 * Both of these were verified against the sandbox on 2026-09-12, because getting
 * either wrong is expensive against 14,714 live products:
 *
 *   PUT /products/{id} PATCHES.  Sending { barcode } alone left all 25 populated
 *   fields intact — title, price, sku, VAT, SEO — on a real value change, not
 *   just a no-op. So a targeted barcode write is safe.
 *
 *   `barcode: null` is REJECTED with HTTP 400 ("Invalid value"). The empty
 *   string clears it and reads back as null. This matters: the unwind phase
 *   clears a code before rewriting it, and null would have failed mid-run and
 *   stranded those products.
 *
 * Sitoo also holds `barcodealiases`, a list of additional codes that scan — see
 * addBarcodeAlias.
 */
export async function updateBarcode(
  productId: number,
  barcode: string | null,
  target?: SitooTarget
): Promise<void> {
  await call(
    `/products/${productId}`,
    { method: "PUT", body: JSON.stringify({ barcode: barcode ?? "" }) },
    target
  );
}

/**
 * Write a SKU.
 *
 * Needed because a merge can change the master's spelling while the channel keeps
 * the old one, and our linker cannot see it: `normalizeSku` uppercases before
 * comparing, so LIV-Needle-W-L and LIV-NEEDLE-W-L look identical to us and differ
 * to anything joining on raw text — Pio and the shop stocktake both do.
 *
 * Verified against the sandbox on 2026-09-15, same way the barcode write was:
 *
 *   PUT /products/{id} with { sku } PATCHES. No populated field was lost.
 *
 *   A CASE-ONLY change is accepted — Sitoo does not treat it as a no-op, which
 *   is the whole point here.
 *
 *   `sku: ""` is REJECTED with HTTP 400. A SKU cannot be blanked, only replaced.
 */
export async function updateSku(
  productId: number,
  sku: string,
  target?: SitooTarget
): Promise<void> {
  if (!sku.trim()) throw new Error("refusing to blank a SKU — Sitoo rejects it anyway");
  await call(
    `/products/${productId}`,
    { method: "PUT", body: JSON.stringify({ sku }) },
    target
  );
}

/**
 * Write a title and/or a retail price on a product that already exists.
 *
 * The counterpart to updateBarcode and updateSku, and safe for the same
 * sandbox-verified reason: `PUT /products/{id}` PATCHES, so sending only the
 * keys that changed leaves the other ~25 populated fields intact.
 *
 * What is deliberately NOT sent:
 *
 *   `moneypriceorg`. It is the struck-through "original" price and reads "0.00"
 *   on all the store-vintage products. api-creator's family PUT defaults it to
 *   the retail price because that endpoint demands all three; this one does not
 *   have to, and writing it would show every repriced garment as a discount.
 *
 *   A size suffix on the title. The title is whatever the master holds, verbatim.
 *   `createOne` appends the size label, which is where the 16 live titles ending
 *   ", OS" and " OS" came from — but the size is already carried in the family's
 *   `attributes`, and the online-vintage drop flow is the only place a size
 *   belongs in a title (there it is typed into the name, for Shopify).
 */
export async function updateTitleAndPrice(
  productId: number,
  patch: { title?: string; moneyprice?: string },
  target?: SitooTarget
): Promise<void> {
  const body: Record<string, string> = {};
  if (patch.title !== undefined) {
    if (!patch.title.trim())
      throw new Error("refusing to blank a Sitoo title");
    body.title = patch.title;
  }
  if (patch.moneyprice !== undefined) body.moneyprice = patch.moneyprice;
  // Nothing to say is not a request to make.
  if (!Object.keys(body).length) return;
  await call(`/products/${productId}`, { method: "PUT", body: JSON.stringify(body) }, target);
}

/**
 * Additional codes that also scan to this product.
 *
 * This is the answer to the store-label problem. Sitoo holds shop-printed codes
 * on GS1's restricted 99* range for products whose manufacturer EAN is known —
 * Norda is 0990497800682 in the POS and 0872236017271 everywhere else. Both are
 * correct, for different questions, and the master has one slot for them.
 *
 * With aliases neither has to be discarded: whichever scans stays primary and
 * the other becomes an alias, so both resolve at the till.
 *
 * Verified against the sandbox: the field takes a list of plain strings. A list
 * of objects is rejected with "Invalid value in barcodealiases (Not string)".
 */
export async function setBarcodeAliases(
  productId: number,
  aliases: string[],
  target?: SitooTarget
): Promise<void> {
  await call(
    `/products/${productId}`,
    { method: "PUT", body: JSON.stringify({ barcodealiases: aliases }) },
    target
  );
}

// ---------------------------------------------------------------------------
// Reference data: categories and manufacturers
// ---------------------------------------------------------------------------
//
// Both endpoints are documented (developer.sitoo.com), and neither has ever been
// called from this repo — the client only ever touched /products. So both
// readers fall back: on any failure they derive the same information from the
// product list, which scripts/reconcile/fetch.py has proven works by pulling
// `defaultcategoryid` and `manufacturerid` into snapshots for months.
//
// Sitoo is the only one of the three channels with real category ids and a
// hierarchy, which is why it is worth asking properly before falling back.

export interface SitooCategory {
  categoryid: number;
  title: string | null;
  categoryparentid?: number | null;
  visible?: boolean;
}

export interface SitooManufacturer {
  externalcompanyid: number;
  name: string;
  countryid?: string | null;
}

export interface SitooReferenceResult<T> {
  items: T[];
  /** "endpoint" when the documented route answered; "derived" when we fell back. */
  source: "endpoint" | "derived";
  note?: string;
}

export async function listCategories(
  target?: SitooTarget
): Promise<SitooReferenceResult<SitooCategory>> {
  try {
    const items = await page<SitooCategory>("/categories", target);
    return { items, source: "endpoint" };
  } catch (err) {
    return {
      items: [],
      source: "derived",
      note: `GET /categories failed (${err instanceof Error ? err.message.slice(0, 160) : "unknown"}). Category ids can still be read from products.`,
    };
  }
}

export async function listManufacturers(
  target?: SitooTarget
): Promise<SitooReferenceResult<SitooManufacturer>> {
  try {
    const items = await page<SitooManufacturer>("/manufacturers", target);
    return { items, source: "endpoint" };
  } catch (err) {
    return {
      items: [],
      source: "derived",
      note: `GET /manufacturers failed (${err instanceof Error ? err.message.slice(0, 160) : "unknown"}). Manufacturer ids can still be read from products.`,
    };
  }
}

/**
 * Products with the reference fields attached, for the fallback path and for
 * counting how many products carry each value.
 *
 * `fields=` is used deliberately: the introduction warns that some fields are
 * calculated and asking for everything makes the request unnecessarily long.
 */
export interface SitooProductRefs {
  productid: number;
  sku: string;
  defaultcategoryid?: number | null;
  manufacturerid?: number | null;
}

export async function listProductRefs(target?: SitooTarget): Promise<SitooProductRefs[]> {
  return page<SitooProductRefs>(
    "/products?fields=productid,sku,defaultcategoryid,manufacturerid",
    target
  );
}

/** Shared pager. Sitoo answers `start`/`num` with a max page of 1000. */
async function page<T>(path: string, target?: SitooTarget): Promise<T[]> {
  const out: T[] = [];
  const join = path.includes("?") ? "&" : "?";
  for (let start = 0; ; start += 1000) {
    const res = await call<{ items: T[] }>(
      `${path}${join}start=${start}&num=1000`,
      undefined,
      target
    );
    const items = res?.items ?? [];
    out.push(...items);
    if (items.length < 1000) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Creating product
// ---------------------------------------------------------------------------
//
// Every call here is SEQUENTIAL by construction. Sitoo permits no concurrent
// requests — two in flight returns `429: Too many connections` — and this
// codebase has already hit that once by parallelising two reads.

export interface SitooProductCreate {
  sku: string;
  title?: string;
  descriptionshort?: string;
  moneyprice?: string;
  moneypricein?: string;
  vatid?: number;
  defaultcategoryid?: number;
  manufacturerid?: number;
  barcode?: string;
  activepos?: boolean;
  stockcountenable?: boolean;
}

/** One batch create. Sitoo's own guide recommends ~200 SKUs per request. */
export async function createProducts(
  products: SitooProductCreate[],
  target?: SitooTarget
): Promise<Array<{ statuscode: number; return?: number; errortext?: string }>> {
  if (!products.length) return [];
  if (products.length > 200)
    throw new Error(
      `Sitoo recommends batches of 200 SKUs; ${products.length} were passed. Chunk first.`
    );
  // A batch returns HTTP 200 even when individual items fail, so the caller MUST
  // read each item's own statuscode. That is why this returns the raw array.
  return call<Array<{ statuscode: number; return?: number; errortext?: string }>>(
    "/products",
    { method: "POST", body: JSON.stringify(products) },
    target
  );
}

/**
 * Create manufacturers — Sitoo's brand record, read back as `externalcompanyid`.
 *
 * Per developer.sitoo.com/api-reference/manufacturers: POST takes an ARRAY (there
 * is no single-add endpoint), `name` is the only required field, and each item
 * answers `{ statuscode, return }` with the new id in `return`. Same batch
 * convention as createProducts, so the caller reads each item's statuscode.
 */
export async function createManufacturers(
  manufacturers: Array<{ name: string }>,
  target: SitooTarget
): Promise<Array<{ statuscode: number; return?: number; errortext?: string }>> {
  if (!manufacturers.length) return [];
  return call<Array<{ statuscode: number; return?: number; errortext?: string }>>(
    "/manufacturers",
    { method: "POST", body: JSON.stringify(manufacturers) },
    target
  );
}

/**
 * Create one category in Sitoo's navigation.
 *
 * Per developer.sitoo.com/api-reference/categories: POST takes a single OBJECT
 * (unlike manufacturers and products, which take arrays) with `title` required
 * and `categoryparentid` optional, and answers with the new categoryid as a bare
 * number.
 */
export async function createCategory(
  input: { title: string; categoryparentid?: number },
  target: SitooTarget
): Promise<number> {
  const id = await call<number>(
    "/categories",
    { method: "POST", body: JSON.stringify(input) },
    target
  );
  if (typeof id !== "number" || !Number.isFinite(id))
    throw new Error(`Sitoo did not return a category id (got ${JSON.stringify(id)})`);
  return id;
}

/** Whether credentials for this target are present, without throwing. */
export function sitooConfigured(target: SitooTarget): boolean {
  try {
    env(target);
    return true;
  } catch {
    return false;
  }
}

export interface SitooVariantGroup {
  name: string;
  options: string[];
}

export interface SitooVariantRow {
  /** 0 creates a new child. The main variant carries its own productid. */
  productid: number;
  sku: string;
  /**
   * DEPRECATED on the product schema, and REQUIRED here.
   *
   * Sending the variants PUT without it returns
   * `400: Missing required field 'active'.` — measured, not guessed. This is
   * the documented "all fields always need to be sent, including deprecated
   * ones, or they reset to defaults" hazard arriving in person.
   */
  active: boolean;
  activepos: boolean;
  /**
   * Deprecated, required, and a STRING despite reading like a status code —
   * sending a number returns `Invalid field value 'deliverystatus' should be
   * string.` Each of these three facts cost a round trip to discover.
   */
  deliverystatus: string;
  title: string;
  /** One value per group, positionally matched against that group's options. */
  attributes: string[];
  /**
   * The price fields are all REQUIRED on this endpoint even though the spec
   * marks moneypriceorg and moneyofferprice as optional or deprecated on the
   * product schema. "All fields for the Set Product Variants endpoint always
   * need to be sent, otherwise they will be overwritten with default values" is
   * the documented behaviour, and it is enforced as a 400 rather than a silent
   * reset.
   */
  moneyprice: string;
  moneypriceorg: string;
  moneyofferprice: string;
  moneypricein?: string;
  /** Required here. Empty string clears it; null is rejected outright. */
  barcode: string;
  barcodealiases?: string[];
  /** Deprecated, but the guide says to keep sending it, uniquely. The SKU is
   *  what it recommends using. */
  friendly: string;
}

export interface SitooVariants {
  groups: SitooVariantGroup[];
  variants: SitooVariantRow[];
}

/**
 * Narrow a row as READ to a row that may be WRITTEN.
 *
 * GET /productvariants returns more than PUT accepts, and the PUT does not
 * ignore the extras — it rejects the whole request:
 *
 *   400 Invalid field 'pricelisthasvolume' provided in request body
 *
 * which is how a Sitoo update failed on a four-size family after Shopify and
 * Loom had already succeeded. Anything spreading a row from the GET back into
 * the PUT carries that field along, so the rows a family push leaves untouched
 * have to be rebuilt from this allowlist exactly like the ones it changes.
 *
 * Optional keys are carried only when present: sending `moneypricein: undefined`
 * is not the same as omitting it, and an absent barcode alias list must not
 * become an empty one.
 */
export function toWritableVariantRow(v: SitooVariantRow): SitooVariantRow {
  return {
    productid: v.productid,
    sku: v.sku,
    active: v.active,
    activepos: v.activepos,
    deliverystatus: v.deliverystatus,
    title: v.title,
    attributes: v.attributes,
    moneyprice: v.moneyprice,
    moneypriceorg: v.moneypriceorg,
    moneyofferprice: v.moneyofferprice,
    // Unconditional. The variants PUT answers `400 Missing required field
    // 'moneypricein'` to an absent one — the schema calls it optional and the
    // endpoint does not — so a row read back without it must still be written
    // with it. "0.00" is what Sitoo writes itself when a create omits it.
    moneypricein: v.moneypricein ?? "0.00",
    barcode: v.barcode,
    ...(v.barcodealiases !== undefined ? { barcodealiases: v.barcodealiases } : {}),
    friendly: v.friendly,
  };
}

export async function getProductVariants(
  productId: number,
  target?: SitooTarget
): Promise<SitooVariants | null> {
  try {
    return await call<SitooVariants>(`/products/${productId}/productvariants`, undefined, target);
  } catch {
    return null;
  }
}

/**
 * Set a product's whole variant family.
 *
 * FULL REPLACEMENT: "any variants omitted from the payload will be deleted."
 * Callers must GET the current set and merge — never send a partial family.
 *
 * Returns `true` and nothing else, so new child productids have to be learned by
 * re-reading the product.
 */
export async function setProductVariants(
  productId: number,
  variants: SitooVariants,
  target?: SitooTarget
): Promise<boolean> {
  const res = await call<boolean>(
    `/products/${productId}/productvariants`,
    { method: "PUT", body: JSON.stringify(variants) },
    target
  );
  return res === true || res === null;
}

/** Products matching a set of SKUs. Used to prove nothing exists before creating. */
export async function findProductsBySku(
  skus: string[],
  target?: SitooTarget
): Promise<SitooProduct[]> {
  const out: SitooProduct[] = [];
  // COMMA-SEPARATED, and this is not a style choice.
  //
  // Repeated `sku=a&sku=b&sku=c` returns HTTP 200 with only the LAST value's
  // product — measured against the sandbox: three real SKUs, one row back, no
  // error. A create path built on that would conclude two of the three did not
  // exist and duplicate them. `sku=a,b,c` returns all three, and so does
  // `sku[]=`; the comma form is what the product-catalogue guide shows.
  //
  // Chunked and sequential: no concurrency, and a URL has a length limit.
  for (let i = 0; i < skus.length; i += 50) {
    const chunk = skus.slice(i, i + 50);
    const q = `sku=${encodeURIComponent(chunk.join(","))}`;
    const res = await call<{ items: SitooProduct[] }>(
      `/products?${q}&fields=productid,sku,barcode,title,variantparentid,moneyprice,moneypriceorg&start=0&num=1000`,
      undefined,
      target
    );
    out.push(...(res?.items ?? []));
  }
  return out;
}

/** Total product count on the site. The tripwire for the 12 September incident. */
export async function productCount(target?: SitooTarget): Promise<number | null> {
  try {
    const res = await call<{ totalcount?: number }>(
      "/products?start=0&num=1&fields=productid",
      undefined,
      target
    );
    return res?.totalcount ?? null;
  } catch {
    return null;
  }
}

/**
 * Remove a product. Used only to clean up after a sandbox rehearsal.
 *
 * There is no caller in any production path, and there should not be: thirteen
 * products disappeared from Sitoo unexplained on 12 September, and this codebase
 * should never be a candidate explanation for the next thirteen.
 */
export async function deleteProduct(productId: number, target?: SitooTarget): Promise<void> {
  const resolved = resolveTarget(target);
  if (resolved !== "sandbox")
    throw new Error(
      `Refusing to delete Sitoo product ${productId} outside the sandbox. ` +
        `Nothing in Origio deletes production product.`
    );
  await call(`/products/${productId}`, { method: "DELETE" }, resolved);
}

// ---------------------------------------------------------------------------
// Price lists and vouchers — flash sales (src/lib/flash-sales).
//
// How Livid's seasonal sales have run in the stores (read from production
// 2026-12-02): a price list per sale ("SS26 Sale", tag SS26) holding the sale
// price per SKU, and a type-400 voucher, PricelistActivate, whose
// `pricelisttags` names that tag. No code, so the till applies it on its own.
// When a SKU sits in several active lists the lowest price wins.
//
// These calls only ever CREATE lists and vouchers and switch them off. They do
// not touch products, so none of the family-replacement hazards above apply.
// ---------------------------------------------------------------------------

export interface SitooPricelist {
  pricelistid: number;
  pricelistname: string;
  pricelistdescription?: string | null;
  active: boolean;
  currencycode?: string | null;
  tags: string[];
}

export interface SitooPricelistItem {
  sku: string;
  moneyprice: string;
}

export async function listPricelists(target?: SitooTarget): Promise<SitooPricelist[]> {
  const res = await call<{ items: SitooPricelist[] }>(`/pricelists?num=100`, undefined, target);
  return res?.items ?? [];
}

/** Every item in a price list. The Standard list is ~15,000 rows: ~15 requests. */
export async function listPricelistItems(
  pricelistId: number,
  target?: SitooTarget
): Promise<SitooPricelistItem[]> {
  const out: SitooPricelistItem[] = [];
  for (let start = 0; ; start += 1000) {
    const page = await call<{ items: SitooPricelistItem[] }>(
      `/pricelists/${pricelistId}/pricelistitems?start=${start}&num=1000`,
      undefined,
      target
    );
    const items = page?.items ?? [];
    out.push(...items);
    if (items.length < 1000) break;
  }
  return out;
}

/** Returns the new id. Sitoo allows 100 price lists in all. */
export async function createPricelist(
  body: { pricelistname: string; pricelistdescription?: string; active: boolean; currencycode: string; tags: string[] },
  target?: SitooTarget
): Promise<number> {
  return call<number>(`/pricelists`, { method: "POST", body: JSON.stringify(body) }, target);
}

export async function updatePricelist(
  pricelistId: number,
  patch: Partial<Pick<SitooPricelist, "active" | "pricelistname" | "pricelistdescription">>,
  target?: SitooTarget
): Promise<void> {
  await call(`/pricelists/${pricelistId}`, { method: "PUT", body: JSON.stringify(patch) }, target);
}

/**
 * Set items, in batches. Each item answers on its own; a refusal for one SKU
 * comes back as its own statuscode, so the failures are returned, not thrown.
 */
export async function setPricelistItems(
  pricelistId: number,
  items: SitooPricelistItem[],
  target?: SitooTarget
): Promise<{ sku: string; error: string }[]> {
  const failed: { sku: string; error: string }[] = [];
  for (let i = 0; i < items.length; i += 500) {
    const batch = items.slice(i, i + 500);
    const res = await call<{ statuscode?: number; return?: unknown; message?: string }[]>(
      `/pricelists/${pricelistId}/pricelistitems`,
      { method: "PUT", body: JSON.stringify(batch) },
      target
    );
    // Documented as one { statuscode, return } per item; anything else (a bare
    // `true`) is taken as success rather than thrown after the write landed.
    if (!Array.isArray(res)) continue;
    res.forEach((r, j) => {
      if (r && r.statuscode && r.statuscode >= 300)
        failed.push({ sku: batch[j].sku, error: `${r.statuscode} ${r.message ?? JSON.stringify(r.return)}` });
    });
  }
  return failed;
}

export interface SitooVoucher {
  voucherid: number;
  vouchername: string;
  vouchertype: number;
  activepos?: boolean;
  active?: boolean;
  datestart?: number | null;
  dateend?: number | null;
  pricelisttags?: string[];
  priority?: number;
  voucherstate?: number;
}

export async function getVoucher(voucherId: number, target?: SitooTarget): Promise<SitooVoucher> {
  return call<SitooVoucher>(`/vouchers/${voucherId}`, undefined, target);
}

/** Returns the new id. */
export async function createVoucher(
  body: Omit<SitooVoucher, "voucherid" | "voucherstate">,
  target?: SitooTarget
): Promise<number> {
  return call<number>(`/vouchers`, { method: "POST", body: JSON.stringify(body) }, target);
}

export async function updateVoucher(
  voucherId: number,
  patch: Partial<Omit<SitooVoucher, "voucherid" | "vouchertype" | "voucherstate">>,
  target?: SitooTarget
): Promise<void> {
  await call(`/vouchers/${voucherId}`, { method: "PUT", body: JSON.stringify(patch) }, target);
}

// ---------------------------------------------------------------------------
// Orders (read-only) — what the tills sold, for picking flash-sale products
// ---------------------------------------------------------------------------

export interface SitooOrderLine {
  sku: string;
  quantity: number;
}

/**
 * Every order line since a unix time (seconds), in pages of 1,000 orders.
 * About 2,800 orders in four weeks of November 2026, so three requests.
 * Returns are negative quantities, so a sum is net.
 */
export async function listOrderLinesSince(fromUnix: number, target?: SitooTarget): Promise<SitooOrderLine[]> {
  const out: SitooOrderLine[] = [];
  for (let start = 0; ; start += 1000) {
    const page = await call<{ items: { orderitems?: { sku?: string; quantity?: number }[] }[] }>(
      `/orders.json?orderdatefrom=${Math.floor(fromUnix)}&start=${start}&num=1000&fields=orderid,orderitems`,
      undefined,
      target
    );
    const items = page.items ?? [];
    for (const o of items) {
      for (const l of o.orderitems ?? []) {
        if (l.sku && l.quantity) out.push({ sku: l.sku, quantity: l.quantity });
      }
    }
    if (items.length < 1000) break;
  }
  return out;
}
