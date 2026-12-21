// Units sold per variant SKU over the last few weeks, split stores (Sitoo
// tills) and online (Shopify orders). Feeds the product picker on the flash
// sales page, next to stock, so slow movers with a lot left stand out.
//
// Shopify's sales reports (ShopifyQL) need a scope this app does not have, so
// online is summed from orders; the stores from Sitoo's order lines. Both are
// cached per server instance — the picker is opened many times a day and the
// numbers move slowly.
import { shopifyGraphQL } from "@/lib/shopify/client";
import { listOrderLinesSince } from "@/lib/sitoo/client";

export const SALES_DAYS = 28;
const TTL_MS = 30 * 60_000;

export interface SoldBySku {
  /** Keyed by upper-case variant SKU. */
  stores: Map<string, number>;
  online: Map<string, number>;
  since: string;
}

const cache = new Map<number, { at: number; value: Promise<SoldBySku> }>();

/**
 * Units sold per SKU over the last `days` (default SALES_DAYS), cached per
 * window. 90 days is ~1,300 Shopify orders (~25 s) and ~13,000 till lines (~5 s).
 */
export function unitsSold(days: number = SALES_DAYS): Promise<SoldBySku> {
  const hit = cache.get(days);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = load(days).catch((err) => {
    cache.delete(days);
    throw err;
  });
  cache.set(days, { at: Date.now(), value });
  return value;
}

async function load(days: number): Promise<SoldBySku> {
  const from = new Date(Date.now() - days * 86_400_000);
  const [stores, online] = await Promise.all([storeSales(from), onlineSales(from)]);
  return { stores, online, since: from.toISOString() };
}

function add(m: Map<string, number>, sku: string, n: number) {
  const k = sku.trim().toUpperCase();
  if (!k) return;
  m.set(k, (m.get(k) ?? 0) + n);
}

async function storeSales(from: Date): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  for (const l of await listOrderLinesSince(from.getTime() / 1000)) add(m, l.sku, l.quantity);
  return m;
}

interface OrdersPage {
  orders: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: { lineItems: { nodes: { sku: string | null; currentQuantity: number }[] } }[];
  };
}

// 25 orders × 30 lines keeps each request under the 1,000-point cost limit.
const ORDERS_QUERY = `
  query FlashSold($q: String!, $after: String) {
    orders(first: 25, after: $after, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { lineItems(first: 30) { nodes { sku currentQuantity } } }
    }
  }`;

async function onlineSales(from: Date): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  const q = `created_at:>=${from.toISOString().slice(0, 10)} -status:cancelled`;
  let after: string | null = null;
  for (let i = 0; i < 1000; i++) {
    const page: OrdersPage = await shopifyGraphQL<OrdersPage>(ORDERS_QUERY, { q, after });
    for (const o of page.orders.nodes) {
      for (const l of o.lineItems.nodes) if (l.sku && l.currentQuantity) add(m, l.sku, l.currentQuantity);
    }
    if (!page.orders.pageInfo.hasNextPage) break;
    after = page.orders.pageInfo.endCursor;
  }
  return m;
}
