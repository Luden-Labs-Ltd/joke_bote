import { invoiceReport, invoiceRevision, usd, wholeUsd, adjustment } from "./payroll-invoice.js";
import { authorNameForm } from "./author-name-view.js";
import { batchRevision, workSchedule, invoiceAmount, invoiceTotals, type PayrollRow } from "./payroll.js";
import { monthLabel } from "./month.js";

type Escape = (value: string) => string;
const money = (cents: number) => (cents / 100).toFixed(2);
const decimal = (units: number) => units ? String(units / 100) : "";


export function payrollView(rows: PayrollRow[], month: string, csrf: string, escape: Escape, edit?: number, calculated: string | null = null) {
  const { weekdays, hours } = workSchedule(month);
  const active = rows.filter(row => !row.archived);
  const missing = active.filter(row => !row.rate).length;
  const { net, before, rounding, due, fee, surplus } = invoiceTotals(rows);
  const paid = rows.filter(row => row.net);
  const invoice = `/admin/payroll/invoice?month=${month}`;
  return `<h1>Зарплаты за ${monthLabel(month)}</h1>
  <section>
    <div class="section-heading"><h2>Расчёт в USD</h2>${net ? `<a href="${invoice}">Общий инвойс →</a>` : ""}</div>
    ${active.length ? `<form id="calculate-all" class="pay-actions" method="post" action="/admin/payroll">
      <input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="month" value="${month}">
      <input type="hidden" name="action" value="calculate-all"><input type="hidden" name="batchRevision" value="${batchRevision(rows)}">
      <button data-loading-label="Рассчитываю…">Рассчитать всех</button>
      <span>${weekdays} × 8 ч = ${hours} ч</span>
    </form>
    <p class="muted">Применим ставки за месяц или за час и учтём правки на странице. Сохранённые выплаты без изменений и удалённые выплаты пропустим.</p>
    ${calculated && /^\d{1,6}$/.test(calculated) ? `<p role="status">Рассчитано сейчас: ${calculated}. Всего рассчитано: ${active.filter(row => row.net).length} из ${active.length}.</p>` : ""}
    ${missing ? `<p class="muted">Без ставки: ${missing}. Укажите ставку в карточке сотрудника.</p>` : ""}` : ""}
    <div class="stat-line">К выплате (${paid.length})<strong>${money(net)}</strong></div>
    <div class="stat-line">До округления<strong>${usd(before)}</strong></div>
    <div class="stat-line">Округление за месяц<strong>${adjustment(rounding)}</strong></div>
    <div class="stat-line">К оплате заказчиком<strong>${wholeUsd(due)}</strong></div>
    <div class="stat-line">Удержание 10% от счёта<strong>${usd(fee)}</strong></div>
    <div class="stat-line">${surplus < 0 ? "Не хватает после удержания" : "Остаток после удержания и выплат"}<strong>${usd(surplus)}</strong></div>
    <p class="muted">Каждый инвойс округляется до целого доллара, от 50 центов вверх. Заказчик увидит имена, специализации и суммы к оплате без ставок и удержаний.</p>
    ${paid.length ? `<div class="pay-actions">
      <a href="/admin/payroll/archive?month=${month}&amp;revision=${invoiceRevision(paid)}">Скачать все PDF в ZIP (${paid.length})</a>
      <button type="button" id="preview-report" aria-expanded="false" aria-controls="invoice-report">Превью отчёта</button>
    </div>
    <div id="invoice-report" hidden>
      <div class="pay-actions"><button type="button" id="copy-report">Скопировать</button><span role="status" id="copy-result"></span></div>
      <textarea readonly aria-label="Отчёт для заказчика" lang="ru" rows="${Math.min(paid.length + 5, 16)}">${escape(invoiceReport(paid, month))}</textarea>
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
      <label>Специализация (необязательно)<input name="role" maxlength="100" placeholder="Например, дизайнер"></label>
      <button>Добавить</button>
    </form>
  </details>
  <p><strong>Рабочие дни · ${weekdays} × 8 ч = ${hours} ч</strong></p>
  <p class="muted">Считаем весь месяц с понедельника по пятницу без вычета праздников. Часы можно изменить вручную.</p>
  <p class="muted">Здесь активные сотрудники из «Обзора» и добавленные вручную. В инвойс входят только сохранённые выплаты.</p>
  ${rows.some(row => !row.archived) ? "" : "<p>В этом месяце пока нет активных сотрудников.</p>"}
  ${rows.map((row, index) => {
    const amount = invoiceAmount(row.net);
    const hourly = row.mode === "hourly";
    const fields = `<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="month" value="${month}">
      <input type="hidden" name="id" value="${row.id}"><input type="hidden" name="revision" value="${escape(row.revision)}">`;
    return `${row.archived && !rows[index - 1]?.archived ? '</section><section><h2>Архив выплат</h2>' : ""}<div class="pay-row" id="pay-${row.id}">
      <details ${row.id === edit ? "open" : ""}><summary><strong>${escape(row.name)}</strong>${row.role !== null ? ` <small>${escape(row.role || "Добавлен вручную")}</small>` : ""} <small>#${row.id}</small> ${row.archived ? "(архив)" : ""}
      <small>${row.rate ? hourly ? money(row.rate) + " USD/ч" + (row.hours ? " × " + decimal(row.hours) + " ч" : "") : money(row.rate) + " USD/мес." : ""}</small>
      <b>${row.net ? money(row.net) + " USD" : row.cleared ? "Выплата удалена" : row.rate ? "Не рассчитано" : "Нет ставки"}</b></summary>
      ${!row.archived || row.manual ? authorNameForm(row, month, csrf, "payroll", escape) : ""}
      ${row.archived ? "" : `<form class="filters pay-edit" method="post" action="/admin/payroll">${fields}
        <input type="hidden" name="action" value="save">
        <label>Оплата<select name="mode"><option value="hourly">Почасовая</option><option value="fixed" ${hourly ? "" : "selected"}>За месяц</option></select></label>
        <label><span>${hourly ? "Ставка за час" : "Сумма за месяц"}, USD</span><input name="rate" inputmode="decimal" value="${decimal(row.rate)}" required></label>
        <label ${hourly ? "" : 'style="display:none"'}>Часы за месяц<input name="hours" inputmode="decimal" value="${decimal(row.hours) || hours}" ${hourly ? "required" : "disabled"}></label>
        <button>Сохранить</button></form>`}
      ${row.net ? `<form method="post" action="/admin/payroll" class="filters">${fields}
        <input type="hidden" name="action" value="clear">
        <label><input type="checkbox" required> Убрать выплату за ${month}</label><button class="quiet">Удалить</button></form>` : ""}
      ${row.manual && !row.archived ? `<details><summary>Убрать из активных</summary>
        <p>С ${month} сотрудник больше не будет в активном списке. Сохранённые выплаты останутся в расчётах.</p>
        <form method="post" action="/admin/payroll">${fields}<input type="hidden" name="action" value="archive">
          <button class="quiet">Убрать с выбранного месяца</button></form></details>` : ""}
      </details>
      ${row.net ? `<div class="pay-breakdown"><small>До округления ${usd(amount.before)} · Округление ${adjustment(amount.rounding)}</small>
        <a href="${invoice}&amp;id=${row.id}">Инвойс на ${wholeUsd(amount.due)} →</a></div>` : ""}
    </div>`;
  }).join("")}</section>`;
}

export const payrollJs = `
document.getElementById('calculate-all')?.addEventListener('formdata', event => {
  document.querySelectorAll('.pay-edit').forEach(form => {
    const { mode, rate, hours } = form.elements;
    const initialMode = mode.querySelector('option[selected]')?.value || 'hourly';
    if (mode.value === initialMode && rate.value === rate.defaultValue &&
        (hours.disabled || hours.value === hours.defaultValue)) return;
    const values = new URLSearchParams({ mode: mode.value, rate: rate.value, hours: hours.value });
    event.formData.set('edit-' + form.elements.namedItem('id').value, values.toString());
  });
});
const preview = document.getElementById('preview-report');
if (preview) {
  const panel = document.getElementById('invoice-report');
  const status = document.getElementById('copy-result');
  preview.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    preview.setAttribute('aria-expanded', String(!panel.hidden));
    preview.textContent = panel.hidden ? 'Превью отчёта' : 'Скрыть отчёт';
    status.textContent = '';
  });
  document.getElementById('copy-report').addEventListener('click', async () => {
    const field = panel.querySelector('textarea');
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
#invoice-report[hidden]{display:none}
.pay-add summary{cursor:pointer;font-weight:600;color:#305cb8}.pay-add label,.pay-add input{max-width:100%;min-width:0}
@media(prefers-color-scheme:dark){.pay-add summary{color:#a9c7ff}}
.pay-row{padding:16px 0;border-top:1px solid #94a3b844;overflow-wrap:anywhere}
.pay-row summary{cursor:pointer}.pay-row summary small{margin:0 12px}.pay-row summary b{float:right}
.pay-row summary:after{content:"";display:block;clear:both}.pay-row form,.pay-breakdown{margin-top:14px}
.pay-breakdown{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}.pay-row label,.pay-row input{max-width:100%;min-width:0}
@media(max-width:650px){.pay-row summary b,.pay-row summary small{display:block;float:none;margin:6px 0}}
`;
