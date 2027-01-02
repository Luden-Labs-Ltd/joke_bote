import { gross, type PayrollRow } from "./payroll.js";
import { monthLabel } from "./month.js";

type Escape = (value: string) => string;
const money = (cents: number) => (cents / 100).toFixed(2);
const decimal = (units: number) => units ? String(units / 100) : "";
const total = (rows: PayrollRow[]) => rows.reduce((sum, row) => sum + row.net, 0);

export function payrollView(rows: PayrollRow[], month: string, csrf: string, escape: Escape) {
  const net = total(rows);
  const due = gross(net);
  const paid = rows.filter(row => row.net);
  const invoice = `/admin/payroll/invoice?month=${month}`;
  return `<h1>Зарплаты за ${monthLabel(month)}</h1>
  <section>
    <div class="section-heading"><h2>Расчёт в USD</h2>${net ? `<a href="${invoice}">Общий инвойс →</a>` : ""}</div>
    <div class="stat-line">К выплате (${paid.length})<strong>${money(net)}</strong></div>
    <div class="stat-line">Удержание 10% от инвойса<strong>${money(due - net)}</strong></div>
    <div class="stat-line">К оплате заказчиком<strong>${money(due)}</strong></div>
    <p class="muted">Сумму к выплате делим на 0,9. В общем инвойсе округляем один раз по всей сумме.</p>
    ${paid.some(row => row.archived) ? '<p class="notice">В итог входят сохранённые выплаты скрытых или объединённых сотрудников. Проверьте их перед печатью.</p>' : ""}
  </section>
  <section><h2>Сотрудники</h2>
  <p class="muted">Откройте сотрудника и сохраните расчёт за месяц. Ставка из прошлого периода подставляется автоматически. В инвойс попадут только сохранённые выплаты.</p>
  ${rows.map(row => {
    const hourly = row.mode === "hourly";
    const fields = `<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="month" value="${month}">
      <input type="hidden" name="id" value="${row.id}"><input type="hidden" name="revision" value="${escape(row.revision)}">`;
    return `<div class="pay-row" id="pay-${row.id}">
      <details><summary><strong>${escape(row.name)}</strong> <small>#${row.id}</small> ${row.archived ? "(архив)" : ""}
      <small>${row.rate ? hourly ? money(row.rate) + " USD/ч" + (row.hours ? " × " + decimal(row.hours) + " ч" : "") : money(row.rate) + " USD/мес." : ""}</small>
      <b>${row.net ? money(row.net) + " USD" : "Не рассчитано"}</b></summary>
      ${row.archived ? "" : `<form class="filters pay-edit" method="post" action="/admin/payroll">${fields}
        <input type="hidden" name="action" value="save">
        <label>Оплата<select name="mode"><option value="hourly">Почасовая</option><option value="fixed" ${hourly ? "" : "selected"}>За месяц</option></select></label>
        <label><span>${hourly ? "Ставка за час" : "Сумма за месяц"}, USD</span><input name="rate" inputmode="decimal" value="${decimal(row.rate)}" required></label>
        <label ${hourly ? "" : 'style="display:none"'}>Часы за месяц<input name="hours" inputmode="decimal" value="${decimal(row.hours)}" ${hourly ? "required" : "disabled"}></label>
        <button>Сохранить</button></form>`}
      ${row.net ? `<form method="post" action="/admin/payroll" class="filters">${fields}
        <input type="hidden" name="action" value="clear">
        <label><input type="checkbox" required> Убрать выплату за ${month}</label><button class="quiet">Удалить</button></form>` : ""}
      </details>
      ${row.net ? `<a href="${invoice}&amp;id=${row.id}">Инвойс на ${money(gross(row.net))} USD →</a>` : ""}
    </div>`;
  }).join("") || "<p>Пока нет сотрудников.</p>"}</section>`;
}

export function payrollInvoice(rows: PayrollRow[], month: string, escape: Escape) {
  const net = total(rows);
  const due = gross(net);
  const field = (label: string, value = "") => `<div><small>${label}</small><div class="bill-field" role="textbox" aria-label="${label}" contenteditable="plaintext-only">${value}</div></div>`;
  return `<div class="bill-tools"><a href="/admin/payroll?month=${month}">← Зарплаты</a>
    <p>Заполните реквизиты прямо в инвойсе. Они действуют до обновления страницы. Для PDF выберите «Сохранить как PDF» и отключите колонтитулы.</p>
    <button type="button" id="print-bill">Печать / PDF</button></div>
    <section class="bill" lang="en"><h1>Invoice</h1>
    <div class="bill-grid">${field("Invoice number", month + (rows.length === 1 ? "-" + rows[0].id : "-team"))}
    ${field("Issue date", new Date(Date.now() + 10800000).toISOString().slice(0, 10))}
    ${field("From")}${field("Bill to")}</div>
    <h2>Services · ${month}</h2>
    ${rows.map(row => `<div class="stat-line"><span>${escape(row.name)}<br><small>${row.mode === "hourly" ? decimal(row.hours) + " h × " + money(row.rate) + " USD/h" : "Monthly fee"}</small></span><strong>${money(row.net)} USD</strong></div>`).join("")}
    <div class="stat-line">Fee coverage (10% of total)<strong>${money(due - net)} USD</strong></div>
    <div class="stat-line"><b>Total due</b><strong>${money(due)} USD</strong></div>
    ${field("Payment details")}</section>`;
}

export const payrollJs = `
document.getElementById('print-bill')?.addEventListener('click', () => window.print());
document.querySelectorAll('.pay-edit').forEach(form => {
  const { mode, rate, hours } = form.elements;
  function syncMode() {
    const fixed = mode.value === 'fixed';
    hours.disabled = fixed;
    hours.required = !fixed;
    hours.parentElement.style.display = fixed ? 'none' : '';
    rate.previousElementSibling.textContent = (fixed ? 'Сумма за месяц' : 'Ставка за час') + ', USD';
  }
  mode.addEventListener('change', () => { rate.value = ''; syncMode(); });
  syncMode();
});
`;

export const payrollCss = `
.pay-row{padding:16px 0;border-top:1px solid #94a3b844;overflow-wrap:anywhere}
.pay-row summary{cursor:pointer}.pay-row summary small{margin:0 12px}.pay-row summary b{float:right}
.pay-row summary:after{content:"";display:block;clear:both}.pay-row form,.pay-row>a{margin-top:14px}
.pay-row>a{display:block;text-align:right}.pay-row label,.pay-row input{max-width:100%;min-width:0}
.bill-tools{margin-bottom:20px}.bill{max-width:820px;margin:auto;overflow-wrap:anywhere}
.bill-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:28px}
.bill-field{white-space:pre-wrap;min-height:44px;border:1px solid #94a3b888;border-radius:6px;padding:10px;margin:6px 0}
.bill .stat-line{break-inside:avoid;margin-bottom:12px}.bill strong{white-space:nowrap}
@media(max-width:650px){.pay-row summary b,.pay-row summary small{display:block;float:none;margin:6px 0}.pay-row>a{text-align:left}.bill-grid{grid-template-columns:1fr}}
@media print{body:has(.bill) header,.bill-tools{display:none}body:has(.bill),:root:has(.bill),.bill,.bill small{background:white;color:black}
.bill,.bill-field{border:none;padding:0}.bill-field{min-height:0}.bill-grid{grid-template-columns:1fr 1fr}}
`;
