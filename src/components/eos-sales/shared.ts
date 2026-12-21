import type { ProductStatus } from "@/components/ui/status-badge";

export const SALE_BADGE: Record<"DRAFT" | "ACTIVE" | "ENDING" | "ENDED" | "CANCELLED", { status: ProductStatus; label: string }> = {
  DRAFT: { status: "draft", label: "Draft" },
  ACTIVE: { status: "live", label: "Running" },
  ENDING: { status: "syncing", label: "Ending" },
  ENDED: { status: "archived", label: "Ended" },
  CANCELLED: { status: "archived", label: "Cancelled" },
};

export const ROUND_BADGE: Record<"DRAFT" | "SCHEDULED" | "LIVE" | "DONE", { status: ProductStatus; label: string }> = {
  DRAFT: { status: "draft", label: "Draft" },
  SCHEDULED: { status: "pending", label: "Scheduled" },
  LIVE: { status: "live", label: "Live" },
  DONE: { status: "archived", label: "Done" },
};

const TZ = "Europe/Oslo";
export const fmtWhen = (d: Date) =>
  `${d.toLocaleDateString("nb-NO", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" })} ${d.toLocaleTimeString("nb-NO", { timeZone: TZ, hour: "2-digit", minute: "2-digit" })}`;
export const kr = (v: number | null | undefined) => (v == null ? "—" : v.toLocaleString("nb-NO"));

/** A Date as the value of a datetime-local input, in the browser's zone. */
export function toLocalInput(d: Date | null): string {
  if (!d) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
