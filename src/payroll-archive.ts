import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import PDFDocument from "pdfkit";
import { zipSync } from "fflate";
import { invoiceData } from "./payroll-invoice.js";
import type { PayrollRow } from "./payroll.js";

const require = createRequire(import.meta.url);
const regular = require.resolve("dejavu-fonts-ttf/ttf/DejaVuSansCondensed.ttf");
const bold = require.resolve("dejavu-fonts-ttf/ttf/DejaVuSansCondensed-Bold.ttf");

async function invoicePdf(row: PayrollRow, month: string, now: Date) {
  const { issuer, template, po, item, number, date, amount } = invoiceData([row], month, true, now);
  const doc = new PDFDocument({ size: "LETTER", margin: 0, info: { Title: "Invoice " + number } });
  const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", chunk => chunks.push(chunk));
    doc.once("end", () => resolve(Buffer.concat(chunks)));
    doc.once("error", reject);
  });
  const ink = "#333333", muted = "#777777";
  function text(value: string, x: number, y: number, width: number, right = false, color = ink, strong = false, size = 10) {
    doc.font(strong ? bold : regular).fontSize(size).fillColor(color);
    const options = { width, align: right ? "right" as const : "left" as const };
    doc.text(value, x, y, options);
    return doc.y;
  }
  const issuerEnd = text(issuer, 48, 24, 290, false, ink, true);
  text("INVOICE", 350, 19, 224, true, ink, false, 28);
  text("# " + number, 350, 55, 221, true, muted, false, 12);
  const top = Math.max(122, issuerEnd + 18);
  text("Bill To:", 48, top, 125, false, muted);
  text("Ship To:", 182, top, 125, false, muted);
  const [first, ...rest] = template.billTo.split(/\r?\n/);
  const afterFirst = text(first, 48, top + 16, 128, false, ink, true);
  const clientEnd = text(rest.join("\n"), 48, afterFirst, 128);
  const shipEnd = text(issuer, 182, top + 16, 125, false, ink, true);
  function pair(label: string, value: string, y: number, balance = false) {
    if (balance) doc.roundedRect(317, y - 5, 270, 26, 3).fill("#f5f5f5");
    const size = balance ? 11 : 10;
    text(label, 318, y, 144, true, balance ? ink : muted, balance, size);
    return text(value, 465, y, 102, true, ink, balance, size);
  }
  let y = top - 14;
  for (const [label, value] of [["Date:", date], ["Payment Terms:", template.terms], ["PO Number:", po]]) {
    y = Math.max(y + 22, pair(label, value, y) + 5);
  }
  pair("Balance Due:", amount, y + 1, true);
  const table = Math.max(328, clientEnd + 40, shipEnd + 40, y + 42);
  if (table > 610 || doc.bufferedPageRange().start > 0) {
    doc.end();
    await result;
    throw new Error("Invoice content exceeds one page");
  }
  doc.roundedRect(29, table, 554, 21, 3).fill("#393939");
  text("Item", 44, table + 4, 300, false, "white");
  text("Quantity", 372, table + 4, 65, false, "white");
  text("Rate", 434, table + 4, 59, true, "white");
  text("Amount", 498, table + 4, 69, true, "white");
  text(item, 44, table + 29, 310);
  text("1", 372, table + 29, 45);
  const size = Math.min(10, 700 / doc.font(regular).fontSize(10).widthOfString(amount));
  text(amount, 420, table + 29, 73, true, ink, false, size);
  text(amount, 494, table + 29, 73, true, ink, false, size);
  pair("Subtotal:", amount, table + 92);
  pair("Tax (0%):", "$0", table + 114);
  pair("Total:", amount, table + 136);
  doc.end();
  return result;
}

function filename(row: PayrollRow, month: string) {
  const name = row.name.normalize("NFC").replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim();
  let short = "";
  for (const char of name) {
    if (Buffer.byteLength(short + char) > 180) break;
    short += char;
  }
  return `Invoice ${short || "Employee"} ${month}-${row.id}.pdf`;
}

export async function payrollArchive(rows: PayrollRow[], month: string) {
  const files: Record<string, Uint8Array> = Object.create(null);
  const now = new Date();
  for (const row of rows) {
    files[filename(row, month)] = await invoicePdf(row, month, now);
    await setImmediate();
  }
  return zipSync(files, { level: 0 });
}
