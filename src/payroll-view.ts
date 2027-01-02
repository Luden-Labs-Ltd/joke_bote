import { invoiceReport, invoiceRevision, usd } from "./payroll-invoice.js";
import { authorNameForm } from "./author-name-view.js";
import { gross, type PayrollRow } from "./payroll.js";
import { monthDays, monthLabel } from "./month.js";

type Escape = (value: string) => string;
const money = (cents: number) => (cents / 100).toFixed(2);
const decimal = (units: number) => units ? String(units / 100) : "";
const total = (rows: PayrollRow[]) => rows.reduce((sum, row) => sum + row.net, 0);

export function payrollView(rows: PayrollRow[], month: string, csrf: string, escape: Escape, edit?: number) {
  const weekdays = monthDays(month).filter(date => {
    const day = new Date(date).getUTCDay();
    return day >= 1 && day <= 5;
  }).length;
  const hours = weekdays * 8;
  const net = total(rows);
  const due = gross(net);
  const paid = rows.filter(row => row.net);
  const separate = paid.reduce((sum, row) => sum + gross(row.net), 0);
  const invoice = `/admin/payroll/invoice?month=${month}`;
  return `<h1>Зарплаты за ${monthLabel(month)}</h1>
  <section>
    <div class="section-heading"><h2>Расчёт в USD</h2>${net ? `<a href="${invoice}">Общий инвойс →</a>` : ""}</div>
    <div class="stat-line">К выплате (${paid.length})<strong>${money(net)}</strong></div>
    <div class="stat-line">Удержание 10% от инвойса<strong>${money(due - net)}</strong></div>
    <div class="stat-line">К оплате заказчиком<strong>${money(due)}</strong></div>
    <p class="muted">Сумму к выплате делим на 0,9. В общем инвойсе округляем один раз по всей сумме.</p>
    ${paid.length ? `<div class="pay-actions">
      <a href="/admin/payroll/archive?month=${month}&amp;revision=${invoiceRevision(paid)}">Скачать все PDF в ZIP (${paid.length})</a>
      <button type="button" id="preview-report" aria-expanded="false" aria-controls="invoice-report">Превью отчёта</button>
    </div>
    ${separate !== due ? `<p class="notice">Сумма отдельных инвойсов ${usd(separate)}. В каждом PDF округление выполняется отдельно.</p>` : ""}
    <div id="invoice-report" hidden>
      <div class="pay-actions"><label>Язык отчёта <select id="report-language"><option value="en">English</option><option value="ru">Русский</option></select></label>
      <button type="button" id="copy-report">Скопировать</button><span role="status" id="copy-result"></span></div>
      ${(["en", "ru"] as const).map(lang => `<textarea readonly id="report-${lang}" aria-label="Отчёт для заказчика" lang="${lang}" rows="${Math.min(paid.length + 5, 16)}" ${lang === "ru" ? "hidden" : ""}>${escape(invoiceReport(paid, month, lang))}</textarea>`).join("")}
    </div>` : '<p class="muted">Сохраните выплату, чтобы скачать инвойсы и скопировать отчёт для заказчика.</p>'}
    ${paid.some(row => row.archived) ? '<p class="notice">В итог входят сохранённые выплаты сотрудников из архива. Проверьте их перед печатью.</p>' : ""}
  </section>
  <section><h2>Активные сотрудники</h2>
  <details class="pay-add"><summary>+ Добавить сотрудника</summary>
    <p class="muted">Сотрудник появится в зарплатах с выбранного месяца. Аккаунт GitHub не нужен.</p>
    <form class="filters" method="post" action="/admin/payroll">
      <input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="month" value="${month}">
      <input type="hidden" name="action" value="add">
      <label>Имя сотрудника<input name="name" required maxlength="100"></label>
      <label>Роль (необязательно)<input name="role" maxlength="100" placeholder="Например, дизайнер"></label>
      <button>Добавить</button>
    </form>
  </details>
  <p><strong>Рабочие дни · ${weekdays} × 8 ч = ${hours} ч</strong></p>
  <p class="muted">Считаем весь месяц с понедельника по пятницу без вычета праздников. Часы можно изменить вручную.</p>
  <p class="muted">Здесь активные сотрудники из «Обзора» и добавленные вручную. В инвойс входят только сохранённые выплаты.</p>
  ${rows.some(row => !row.archived) ? "" : "<p>В этом месяце пока нет активных сотрудников.</p>"}
  ${rows.map((row, index) => {
    const hourly = row.mode === "hourly";
    const fields = `<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="month" value="${month}">
      <input type="hidden" name="id" value="${row.id}"><input type="hidden" name="revision" value="${escape(row.revision)}">`;
    return `${row.archived && !rows[index - 1]?.archived ? '</section><section><h2>Архив выплат</h2>' : ""}<div class="pay-row" id="pay-${row.id}">
      <details ${row.id === edit ? "open" : ""}><summary><strong>${escape(row.name)}</strong>${row.role !== null ? ` <small>${escape(row.role || "Добавлен вручную")}</small>` : ""} <small>#${row.id}</small> ${row.archived ? "(архив)" : ""}
      <small>${row.rate ? hourly ? money(row.rate) + " USD/ч" + (row.hours ? " × " + decimal(row.hours) + " ч" : "") : money(row.rate) + " USD/мес." : ""}</small>
      <b>${row.net ? money(row.net) + " USD" : "Не рассчитано"}</b></summary>
      ${!row.archived || row.role !== null ? authorNameForm(row, month, csrf, "payroll", escape) : ""}
      ${row.archived ? "" : `<form class="filters pay-edit" method="post" action="/admin/payroll">${fields}
        <input type="hidden" name="action" value="save">
        <label>Оплата<select name="mode"><option value="hourly">Почасовая</option><option value="fixed" ${hourly ? "" : "selected"}>За месяц</option></select></label>
        <label><span>${hourly ? "Ставка за час" : "Сумма за месяц"}, USD</span><input name="rate" inputmode="decimal" value="${decimal(row.rate)}" required></label>
        <label ${hourly ? "" : 'style="display:none"'}>Часы за месяц<input name="hours" inputmode="decimal" value="${decimal(row.hours) || hours}" ${hourly ? "required" : "disabled"}></label>
        <button>Сохранить</button></form>`}
      ${row.net ? `<form method="post" action="/admin/payroll" class="filters">${fields}
        <input type="hidden" name="action" value="clear">
        <label><input type="checkbox" required> Убрать выплату за ${month}</label><button class="quiet">Удалить</button></form>` : ""}
      ${row.role !== null && !row.archived ? `<details><summary>Убрать из активных</summary>
        <p>С ${month} сотрудник больше не будет в активном списке. Сохранённые выплаты останутся в расчётах.</p>
        <form method="post" action="/admin/payroll">${fields}<input type="hidden" name="action" value="archive">
          <button class="quiet">Убрать с выбранного месяца</button></form></details>` : ""}
      </details>
      ${row.net ? `<a href="${invoice}&amp;id=${row.id}">Инвойс на ${money(gross(row.net))} USD →</a>` : ""}
    </div>`;
  }).join("")}</section>`;
}

export const payrollJs = `
const preview = document.getElementById('preview-report');
if (preview) {
  const panel = document.getElementById('invoice-report');
  const language = document.getElementById('report-language');
  const status = document.getElementById('copy-result');
  preview.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    preview.setAttribute('aria-expanded', String(!panel.hidden));
    preview.textContent = panel.hidden ? 'Превью отчёта' : 'Скрыть отчёт';
    status.textContent = '';
  });
  function showReport() {
    panel.querySelectorAll('textarea').forEach(field => { field.hidden = field.lang !== language.value; });
    status.textContent = '';
  }
  language.addEventListener('change', showReport);
  window.addEventListener('pageshow', showReport);
  document.getElementById('copy-report').addEventListener('click', async () => {
    const field = panel.querySelector('textarea:not([hidden])');
    try {
      await navigator.clipboard.writeText(field.value);
      status.textContent = 'Скопировано';
    } catch {
      field.focus();
      field.select();
      status.textContent = 'Текст выделен. Скопируйте его вручную.';
    }
  });
}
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
.pay-actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin:14px 0}
.pay-actions a{background:#305cb8;color:white;border-radius:8px;padding:10px 13px}
#invoice-report textarea{width:100%;font:inherit;line-height:1.5;padding:12px;border-radius:8px;border:1px solid #94a3b888;resize:vertical}
#invoice-report [hidden],#invoice-report[hidden]{display:none}
.pay-add summary{cursor:pointer;font-weight:600;color:#305cb8}.pay-add label,.pay-add input{max-width:100%;min-width:0}
@media(prefers-color-scheme:dark){.pay-add summary{color:#a9c7ff}}
.pay-row{padding:16px 0;border-top:1px solid #94a3b844;overflow-wrap:anywhere}
.pay-row summary{cursor:pointer}.pay-row summary small{margin:0 12px}.pay-row summary b{float:right}
.pay-row summary:after{content:"";display:block;clear:both}.pay-row form,.pay-row>a{margin-top:14px}
.pay-row>a{display:block;text-align:right}.pay-row label,.pay-row input{max-width:100%;min-width:0}
@media(max-width:650px){.pay-row summary b,.pay-row summary small{display:block;float:none;margin:6px 0}.pay-row>a{text-align:left}}
`;
