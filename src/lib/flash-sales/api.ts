// Shared request handling for the flash sale routes.
import { NextResponse } from "next/server";
import { ForbiddenError, requirePermission } from "@/lib/auth/session";
import { normalizeSelection, type FlashSelection } from "./select";

export async function guard(permission: "read" | "catalog" | "admin" = "catalog"): Promise<NextResponse | null> {
  try {
    await requirePermission(permission);
    return null;
  } catch (err) {
    if (err instanceof ForbiddenError) return NextResponse.json({ error: err.message }, { status: 403 });
    throw err;
  }
}

export function fail(err: unknown, status = 500) {
  return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status });
}

export interface SaleInput {
  name: string;
  startsAt: Date;
  endsAt: Date;
  percentOff: number;
  rounding: number;
  channels: string[];
  selection: FlashSelection;
  tagsAdd: string[];
  tagsRemove: string[];
}

const tagList = (v: unknown) =>
  [...new Set((Array.isArray(v) ? v : String(v ?? "").split(",")).map((t) => String(t).trim()).filter(Boolean))];

/** Validate a sale from a request body. Returns the input or an error message. */
export function parseSale(body: Record<string, unknown>): SaleInput | string {
  const name = String(body.name ?? "").trim();
  if (!name) return "A name is required";
  const startsAt = new Date(String(body.startsAt ?? ""));
  const endsAt = new Date(String(body.endsAt ?? ""));
  if (Number.isNaN(startsAt.getTime())) return "Start is not a date";
  if (Number.isNaN(endsAt.getTime())) return "End is not a date";
  if (endsAt <= startsAt) return "The sale must end after it starts";
  const percentOff = Number(body.percentOff);
  if (!Number.isInteger(percentOff) || percentOff < 1 || percentOff > 90) return "Percent off must be a whole number from 1 to 90";
  const rounding = Number(body.rounding ?? 10);
  if (![1, 5, 10, 50, 100].includes(rounding)) return "Rounding must be 1, 5, 10, 50 or 100";
  const channels = (Array.isArray(body.channels) ? body.channels : []).map(String).filter((c) => c === "SHOPIFY" || c === "SITOO");
  if (!channels.length) return "Pick at least one channel";
  return {
    name,
    startsAt,
    endsAt,
    percentOff,
    rounding,
    channels,
    selection: normalizeSelection(body.selection),
    tagsAdd: tagList(body.tagsAdd),
    tagsRemove: tagList(body.tagsRemove),
  };
}
