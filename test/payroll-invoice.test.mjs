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
  assert.match(html, /Balance Due:<b>\$1,111\.11</);
  assert.match(html, /<td>1<\/td><td>\$1,111\.11<\/td><td>\$1,111\.11</);
  assert.match(html, /Tax \(0%\):<span>\$0\.00</);
  assert.doesNotMatch(html, /Иван|125 h|Удержание|USD\/h|<address>/);
  assert.match(print([row, { ...row, net: 20000 }], false), /Total:<span>\$1,333\.33</);
  assert.equal(print([row], true).match(/ИВАН ТЕСТОВ/g).length, 2);
  process.env.PAYROLL_INVOICE_DEFAULTS = "bad";
  assert.match(print([row], true), /INVOICE/);
});

test("customer report sums separately rounded invoices and omits payroll details", () => {
  const rows = [{ name: "Иван Иванов", net: 100003 }, { name: "Jane Smith", net: 100003 }];
  assert.equal(invoiceReport(rows, "2026-12", "en"),
    "Invoices for December 2026\n\nИван Иванов: $1,111.14\nJane Smith: $1,111.14\n\nTotal due: $2,222.28");
  assert.match(invoiceReport(rows, "2026-12", "ru"), /Итого к оплате: \$2,222\.28/);
});
