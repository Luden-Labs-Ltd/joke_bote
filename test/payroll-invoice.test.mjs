import { invoiceAmount, invoiceTotals } from "../dist/payroll.js";
import test from "node:test";
import assert from "node:assert/strict";
import { invoiceReport, payrollInvoice } from "../dist/payroll-invoice.js";

test("invoice shows one gross amount, zero tax and editable escaped billing fields", t => {
  const previous = process.env.PAYROLL_INVOICE_DEFAULTS;
  t.after(() => {
    if (previous === undefined) delete process.env.PAYROLL_INVOICE_DEFAULTS;
    else process.env.PAYROLL_INVOICE_DEFAULTS = previous;
  });
  process.env.PAYROLL_INVOICE_DEFAULTS = JSON.stringify({ issuer: "Test Studio", billTo: "Client\n<address>", terms: "card" });
  const escape = value => value.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const row = { name: "Иван Тестов", id: 1, mode: "hourly", hours: 12500, rate: 800, net: 100000 };
  const print = (rows, individual) => payrollInvoice(rows, "2026-12", escape, individual).split('<section class="bill"')[1];
  const html = print([row], false);
  assert.match(html, /Test Studio/);
  assert.match(html, /Client\n&lt;address&gt;/);
  assert.match(html, /Balance Due:<b>\$1,111</);
  assert.match(html, /<td>1<\/td><td>\$1,111<\/td><td>\$1,111</);
  assert.match(html, /Tax \(0%\):<span>\$0</);
  assert.doesNotMatch(html, /Иван|125 h|Удержание|USD\/h|<address>/);
  assert.match(print([row, { ...row, net: 20000 }], false), /Total:<span>\$1,333</);
  assert.equal(print([row], true).match(/ИВАН ТЕСТОВ/g).length, 2);
  assert.match(html, />N\/A<\/div>/);
  assert.match(html, />Professional services, December 2026</);
  const item = role => print([{ ...row, role }], true);
  assert.match(item(null), />Software development services, December 2026</);
  assert.match(item("Design"), />Design services, December 2026</);
  assert.match(item("AI Video Creator"), />AI video production services, December 2026</);
  assert.match(item(""), />Professional services, December 2026</);
  process.env.PAYROLL_INVOICE_DEFAULTS = JSON.stringify({ po: " PO-42 " });
  assert.match(item("<Art>"), />&lt;Art&gt; services, December 2026</);
  assert.match(item("Design"), />PO-42</);
  process.env.PAYROLL_INVOICE_DEFAULTS = "bad";
  assert.match(print([row], true), /INVOICE/);
});

test("customer report sums separately rounded invoices and omits payroll details", () => {
  const rows = [{ name: "Иван Иванов", role: " Tech\n Lead ", net: 100003 }, { name: "Jane Smith", net: 100003 }];
  assert.equal(invoiceReport(rows, "2026-12").replaceAll("\u00a0", " "),
    "Инвойсы за декабрь 2026 г.\n\nИван Иванов (Tech Lead): $1 111\nJane Smith: $1 111\n\nИтого к оплате: $2 222");
});

test("rounds individual invoices to whole dollars, half up, without changing payroll", () => {
  assert.deepEqual(invoiceAmount(57870), { before: 64300, due: 64300, rounding: 0 });
  assert.deepEqual(invoiceAmount(57824), { before: 64249, due: 64200, rounding: -49 });
  assert.deepEqual(invoiceAmount(57825), { before: 64250, due: 64300, rounding: 50 });
  assert.deepEqual(invoiceTotals([{net: 57825}, {net: 57825}]), {
    net: 115650, before: 128500, due: 128600, rounding: 100, fee: 12860, surplus: 90,
  });
  assert.equal(invoiceTotals([{net: 100000}]).surplus, -10);
});
