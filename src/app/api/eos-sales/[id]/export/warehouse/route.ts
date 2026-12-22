import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import { fail, guard } from "@/lib/eos-sales/api";
import { warehouseOnly } from "@/lib/eos-sales/sheets";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

// GET /api/eos-sales/:id/export/warehouse?round=N — an Excel list of what is on
// the sale (discounted in the round) but in no store, only in the warehouse:
// one row per size the warehouse holds, to pick and send to the stores.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guard("read");
  if (denied) return denied;
  const { id } = await params;
  try {
    const asked = Number(new URL(req.url).searchParams.get("round")) || null;
    const d = await warehouseOnly(id, asked);
    if (!d) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Send to stores", { views: [{ state: "frozen", ySplit: 3 }] });
    ws.getCell("A1").value = `${d.sale.name} — ${d.round ?? "no round"}: only in the warehouse, send to stores`;
    ws.getCell("A1").font = { bold: true, size: 13 };
    ws.getCell("A2").value =
      `${d.products} product(s) on the sale with no stock in any store (${d.discounted} discounted in ${d.round ?? "the round"}, ` +
      `${d.products - d.discounted} with no discount set yet: blank Discount); one row per size in Livid Sentrallager. ` +
      `${d.pool ? `${d.pool} warehouse-only product(s) not added to the sale are left out. ` : ""}` +
      `Stock from Loom, ${d.readAt.toLocaleString("nb-NO", { timeZone: "Europe/Oslo" })}.`;
    ws.getCell("A2").font = { color: { argb: "FF666666" } };
    const cols: [string, number][] = [
      ["Brand", 16], ["Gender", 9], ["Category", 16], ["Product", 34], ["Colourway SKU", 24], ["Size", 9], ["Size SKU", 28],
      ["In warehouse", 13], ["Send", 8], ["Discount", 10], ["Full price", 11], ["Sale price", 11], ["Online", 8],
    ];
    ws.columns = cols.map(([, width]) => ({ width }));
    const head = ws.getRow(3);
    cols.forEach(([h], i) => (head.getCell(i + 1).value = h));
    head.font = { bold: true };
    head.eachCell((c) => (c.border = { bottom: { style: "thin" } }));
    for (const r of d.rows) {
      ws.addRow([r.brand, r.gender ?? "", r.category ?? "", r.title, r.colorwaySku, r.size, r.sku, r.warehouse, null, r.percent ? r.percent / 100 : null, r.fullPrice, r.percent ? r.salePrice : null, r.online ? "yes" : "no"]);
    }
    ws.getColumn(10).numFmt = "0%";
    ws.getColumn(11).numFmt = "#,##0";
    ws.getColumn(12).numFmt = "#,##0";
    ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: cols.length } };
    const total = ws.addRow(["Total", "", "", "", "", "", "", d.rows.reduce((n, r) => n + r.warehouse, 0)]);
    total.font = { bold: true };

    const body = Buffer.from(await wb.xlsx.writeBuffer());
    const safe = `${d.sale.name}-${d.round ?? ""}-warehouse-only`.replace(/[^A-Za-z0-9 _-]+/g, "").replace(/\s+/g, "-");
    return new NextResponse(new Uint8Array(body), {
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="${safe}.xlsx"`,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    return fail(err);
  }
}
