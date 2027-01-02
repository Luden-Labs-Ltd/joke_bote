import { createHash } from "node:crypto";
import { monthLabel } from "./month.js";
import { invoiceAmount, invoiceTotals, type PayrollRow } from "./payroll.js";

function defaults() {
  try {
    const data = JSON.parse(process.env.PAYROLL_INVOICE_DEFAULTS || "{}");
    const text = (key: string) => typeof data?.[key] === "string" ? String(data[key]) : "";
    return { issuer: text("issuer"), billTo: text("billTo"), terms: text("terms"), po: text("po") };
  } catch {
    return { issuer: "", billTo: "", terms: "", po: "" };
  }
}

export const usd = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);

export const wholeUsd = (cents: number) => "$" + (cents / 100).toLocaleString("en-US");
export const adjustment = (cents: number) => (cents > 0 ? "+" : "") + usd(cents);

export function invoiceRevision(rows: PayrollRow[]) {
  return createHash("sha256").update(JSON.stringify(rows.map(r => [r.id, r.name, r.role, r.net, invoiceAmount(r.net).due, r.revision]))).digest("hex");
}

export function invoiceReport(rows: PayrollRow[], month: string) {
  const dollars = (cents: number) => "$" + (cents / 100).toLocaleString("ru-RU");
  return [
    `Инвойсы за ${monthLabel(month)}`, "",
    ...rows.map(row => {
      const name = row.name.replace(/\s+/g, " ");
      const role = row.role?.trim().replace(/\s+/g, " ");
      return `${name}${role ? " (" + role + ")" : ""}: ${dollars(invoiceAmount(row.net).due)}`;
    }),
    "", `Итого к оплате: ${dollars(invoiceTotals(rows).due)}`,
  ].join("\n");
}

function serviceDescription(role: string | null | undefined) {
  if (role === null) return "Software development services";
  const title = role?.trim().replace(/\s+/g, " ");
  if (!title) return "Professional services";
  if (/^(?:graphic )?design(?:er)?$|^дизайн(?:ер)?$/i.test(title)) return "Design services";
  if (/^(ai )?video creator$/i.test(title)) return title.toLowerCase().startsWith("ai ") ? "AI video production services" : "Video production services";
  return /services$/i.test(title) ? title : title + " services";
}

export function invoiceData(rows: PayrollRow[], month: string, individual: boolean, now = new Date()) {
  const template = defaults();
  const issuer = individual ? rows[0].name.toUpperCase() : template.issuer;
  const totals = invoiceTotals(rows);
  const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "Europe/Minsk" }).format(now);
  const number = month.replace("-", "") + (individual ? "-" + rows[0].id : "");
  const period = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(month + "-01T00:00:00Z"));
  const item = serviceDescription(individual ? rows[0].role : undefined) + ", " + period;
  const po = template.po.trim() || "N/A";
  return { template, issuer, po, item, ...totals, amount: wholeUsd(totals.due), date, number };
}

export function payrollInvoice(rows: PayrollRow[], month: string, escape: (value: string) => string, individual: boolean) {
  const { template, issuer, po, item, before, rounding, fee, due, amount, date, number } = invoiceData(rows, month, individual);
  const field = (label: string, value: string, css = "") =>
    `<div class="bill-field ${css}" role="textbox" aria-label="${label}" contenteditable="plaintext-only" spellcheck="false">${escape(value)}</div>`;
  return `<div class="bill-tools"><a href="/admin/payroll?month=${month}">← Зарплаты</a>
    <p>Проверьте номер, дату, PO и реквизиты. Нажмите на поле в инвойсе, чтобы изменить его до печати. Изменения действуют до обновления страницы.</p>
    <details><summary>Расчёт за ${month} · не печатается</summary>
      ${rows.map(row => `<div class="stat-line"><span>${escape(row.name)}${row.role ? " · " + escape(row.role) : ""}<br>${row.mode === "hourly" ? row.hours / 100 + " h × " + (row.rate / 100).toFixed(2) + " USD/h" : "За месяц"}</span><strong>${(row.net / 100).toFixed(2)} USD</strong></div>`).join("")}
      <div class="stat-line">До округления<strong>${usd(before)}</strong></div>
      <div class="stat-line">Округление<strong>${adjustment(rounding)}</strong></div>
      <div class="stat-line">Удержание 10% от счёта<strong>${usd(fee)}</strong></div>
      <div class="stat-line">К оплате<strong>${due / 100} USD</strong></div>
    </details>
    <button type="button" id="print-bill">Печать / PDF</button></div>
    <section class="bill" lang="en">
      <div class="bill-top">${field("From", issuer, "bill-issuer")}
        <div><h1>INVOICE</h1><div class="bill-number"># ${field("Invoice number", number)}</div></div>
      </div>
      <div class="bill-info">
        <div class="bill-party">Bill To:${field("Bill to", template.billTo, "bill-client")}</div>
        <div class="bill-party">Ship To:${field("Ship to", issuer, "bill-issuer")}</div>
        <div class="bill-meta">
          <div>Date:${field("Issue date", date)}</div>
          <div>Payment Terms:${field("Payment terms", template.terms)}</div>
          <div>PO Number:${field("PO number", po)}</div>
          <div class="bill-balance">Balance Due:<b>${amount}</b></div>
        </div>
      </div>
      <table aria-label="Invoice items"><thead><tr><th>Item</th><th>Quantity</th><th>Rate</th><th>Amount</th></tr></thead>
        <tbody><tr><td>${field("Item", item)}</td><td>1</td><td>${amount}</td><td>${amount}</td></tr></tbody></table>
      <div class="bill-meta bill-totals"><div>Subtotal:<span>${amount}</span></div>
        <div>Tax (0%):<span>$0</span></div><div>Total:<span>${amount}</span></div></div>
    </section>`;
}

export const invoiceCss = `
.bill-tools{max-width:816px;margin:0 auto 20px;overflow-wrap:anywhere}.bill-tools summary{cursor:pointer}.bill-tools button{margin-top:14px}
section.bill{box-sizing:border-box;margin:auto;width:100%;max-width:612pt;min-height:792pt;background:#fff;color:#333;border:0;border-radius:0;padding:24pt 29pt;font:10pt/12pt Arial,Helvetica,sans-serif;overflow-wrap:anywhere;color-scheme:light}
.bill-top{display:flex;justify-content:space-between;min-height:80pt;padding:0 9pt 0 19pt;text-align:right;gap:15pt}
.bill h1{font:normal 28pt/30pt Arial,Helvetica,sans-serif;margin:0;color:#393939}
.bill-number{display:flex;justify-content:flex-end;color:#777;font-size:12pt;line-height:17pt;margin:1pt 3pt 0 0;gap:4pt}
.bill-field{white-space:pre-wrap;min-width:12pt;min-height:12pt;color:inherit;overflow-wrap:anywhere}
.bill-issuer,.bill-client::first-line{font-weight:bold}.bill-issuer{text-align:left}
.bill-info{display:grid;grid-template-columns:25% 27% 48%;padding-left:19pt;min-height:224pt;align-items:start}
.bill-party{padding:18pt 9pt 0 0;color:#777}.bill-party .bill-field{color:#333;margin-top:4pt}
.bill-meta{margin-left:-9pt;margin-right:-4pt;color:#777;text-align:right}
.bill-meta>div{display:grid;grid-template-columns:54% 46%;align-items:center;min-height:22pt}
.bill-meta>div>*{padding:0 19pt 0 4pt;color:#333}
.bill-meta .bill-balance{background:#f5f5f5;border-radius:3pt;height:auto;min-height:26pt;color:#333;font:bold 11.5pt/15pt Arial,sans-serif}
.bill table{width:100%;table-layout:fixed;border-spacing:0;font:inherit;color:#333}
.bill th,.bill td{text-align:right;font-weight:400;padding:0 15pt 0 0;width:13.5%}
.bill th:first-child,.bill td:first-child{text-align:left;width:59%;padding-left:15pt}
.bill th:nth-child(2),.bill td:nth-child(2){text-align:left;width:14%;padding-left:17pt;padding-right:0}
.bill th{background:#393939;color:white;height:21pt}.bill th:first-child{border-radius:3pt 0 0 3pt}.bill th:last-child{border-radius:0 3pt 3pt 0}
.bill td{vertical-align:top;padding-top:8pt}.bill-totals{width:48.6%;margin:48pt -4pt 0 auto;break-inside:avoid}
@media screen{.bill-field:hover,.bill-field:focus,.bill-field:empty{outline:1px dashed #91a5c3;background:#f3f7fc}.bill-field:focus{outline:2px solid #305cb8}}
@media screen and (max-width:720px){
  section.bill{min-height:0;padding:18px 12px}.bill-top{padding:0;min-height:80px}.bill h1{font-size:22px;line-height:26px}
  .bill-info{grid-template-columns:1fr 1fr;padding:0;min-height:0}.bill-party{padding-top:0}.bill-meta{grid-column:1/-1;margin:18px 0;width:100%}
  .bill table{font-size:11px}.bill th,.bill td,.bill th:first-child,.bill td:first-child,.bill th:nth-child(2),.bill td:nth-child(2){width:25%;padding:6px 3px}
  .bill-tools .stat-line{flex-wrap:wrap}
}
@media print{
  @page payrollInvoice{size:letter portrait;margin:0}
  html:has(.bill),body:has(.bill),body:has(.bill) main{page:payrollInvoice;background:white;margin:0;padding:0;max-width:none}
  body:has(.bill) header,.bill-tools{display:none}
  .bill-field,.bill-field:focus{outline:0!important;box-shadow:none!important;caret-color:transparent}
  section.bill{min-height:0;print-color-adjust:exact;-webkit-print-color-adjust:exact}
}
`;
