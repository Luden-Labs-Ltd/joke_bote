import { isOrganizationApi, rowTotal, type CostView } from "./costs.js";
import { currentMonth, monthLabel } from "./month.js";

type CostRow = CostView["rows"][number];

const currency = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "USD" });
const money = (cents: number) => currency.format(cents / 100);
const ilsCurrency = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "ILS" });
const ilsMoney = (agorot: number) => ilsCurrency.format(agorot / 100);
function amounts(usd: number | null, ils: number | null | undefined): string {
  const parts = [];
  if (usd !== null) parts.push(money(usd));
  if (ils != null) parts.push(ilsMoney(ils));
  return parts.join(" · ") || "—";
}
const inputMoney = (cents: number | null | undefined) => cents == null ? "" : (cents / 100).toFixed(2);

function groupTotals(rows: CostRow[], key: keyof Pick<CostRow, "owner" | "service">) {
  const totals = new Map<string, { total: number; usdKnown: number; ils: number | null; count: number }>();
  for (const row of rows) {
    const name = row[key];
    const group = totals.get(name) ?? { total: 0, usdKnown: 0, ils: null, count: 0 };
    const amount = rowTotal(row);
    group.count++;
    if (amount !== null) {
      group.total += amount;
      group.usdKnown++;
    }
    if (row.actualIls !== null) group.ils = (group.ils ?? 0) + row.actualIls;
    totals.set(name, group);
  }
  return [...totals].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0], "ru"));
}

export function costView(data: CostView, csrf: string, escapeHtml: (s: string) => string): string {
  const { month, rows } = data;
  const openMonth = currentMonth();
  const usdKnown = rows.filter(row => rowTotal(row) !== null).length;
  const usdFacts = rows.filter(row => row.actual !== null).length;
  const geminiIls = rows.find(row => row.actualIls !== null)?.actualIls ?? null;
  const known = usdKnown + Number(geminiIls !== null);
  const facts = usdFacts + Number(geminiIls !== null);
  const total = rows.reduce((sum, row) => sum + (rowTotal(row) ?? 0), 0);
  const actual = rows.reduce((sum, row) => sum + (row.actual ?? 0), 0);

  function hidden(action: "save" | "remove" | "api-history", id?: number): string {
    return `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
      <input type="hidden" name="month" value="${escapeHtml(month)}">
      <input type="hidden" name="action" value="${action}">
      <input type="hidden" name="id" value="${id ?? ""}">`;
  }

  function editForm(row?: CostRow): string {
    return `<form method="post" action="/admin/costs" class="cost-form">
      ${hidden("save", row?.id)}
      <label>Аккаунт<input name="account" value="${escapeHtml(row?.account ?? "")}" required></label>
      <label>Ответственный<input name="owner" value="${escapeHtml(row?.owner ?? "")}"></label>
      <label>Сервис<input name="service" value="${escapeHtml(row?.service ?? "")}" required></label>
      <label>Оценка, USD<input name="estimate" type="number" min="0" step="0.01" value="${inputMoney(row?.estimate)}"></label>
      ${row?.actualIls == null
        ? `<label>Факт, USD<input name="actual" type="number" min="0" step="0.01" value="${inputMoney(row?.actual)}"></label>`
        : `<label>Факт, ILS<input name="actualIls" type="number" min="0" step="0.01" value="${inputMoney(row.actualIls)}" required></label>`}
      <label class="invoice-checkbox"><input type="checkbox" name="pending" value="1"${row?.pending ? " checked" : ""}> Под вопросом</label>
      <button type="submit">${row ? "Сохранить" : "Добавить"}</button>
    </form>`;
  }

  function totalsSection(title: string, key: "service" | "owner"): string {
    const items = groupTotals(rows, key).map(([name, group]) => {
      const known = group.usdKnown + Number(group.ils !== null);
      return `
      <div class="stat-line"><span>${escapeHtml(name || "Без ответственного")}</span>
        <span class="cost-value"><strong>${amounts(group.usdKnown ? group.total : null, group.ils)}</strong>
          ${known < group.count ? `<small>Учтено ${known} из ${group.count}</small>` : ""}</span></div>`;
    }).join("");
    return `<section><h2>${title}</h2>${items || '<p class="muted">За этот месяц пока нет данных.</p>'}</section>`;
  }

  function entry(row: CostRow) {
    const amount = rowTotal(row);
    return `<details class="cost-entry">
      <summary><span class="cost-entry-heading"><span><strong>${escapeHtml(row.account)}</strong><small>${escapeHtml(row.service)}${row.pending ? " (под вопросом)" : ""} · ${escapeHtml(row.owner || "Без ответственного")}</small></span>
        <span class="cost-value"><strong>${amounts(amount, row.actualIls)}</strong>
          <small>${row.actual !== null || row.actualIls !== null ? "Факт" : row.pending ? "Требует проверки" : row.estimate !== null ? "Оценка" : "Сумма не указана"}</small></span></span></summary>
      ${editForm(row)}
      <details class="cost-stop">
        <summary>Прекратить расход</summary>
        <form method="post" action="/admin/costs">
          ${hidden("remove", row.id)}
          <p class="muted">Расход исчезнет начиная с месяца «${escapeHtml(monthLabel(month))}».</p>
          <button type="submit" data-loading-label="Прекращаю…">Прекратить с этого месяца</button>
        </form>
      </details>
    </details>`;
  }

  const apis = rows.filter(isOrganizationApi);
  const overlaps = apis.filter(api => (rowTotal(api) !== null || api.actualIls !== null) && rows.some(other =>
    other.account !== api.account && rowTotal(other) !== null &&
    (other.service === api.service || (api.service === "Gemini API" && other.service === "Google AI Studio (Gemini)"))
  ));
  const reported = apis.filter(row => row.actual !== null);
  const apiTotal = reported.reduce((sum, row) => sum + (row.actual ?? 0), 0);
  const apiFacts = reported.length + Number(geminiIls !== null);
  const entries = rows.filter(row => !isOrganizationApi(row)).map(entry).join("");
  const trend = data.apiHistory.map(({month: period, openai, gemini, geminiIls}) => {
    const usd = openai === null && gemini === null ? null : (openai ?? 0) + (gemini ?? 0);
    const known = Number(openai !== null) + Number(gemini !== null || geminiIls !== undefined);
    return `<tr><th scope="row"><a href="/admin/costs?month=${period}">${escapeHtml(monthLabel(period))}</a>${period === openMonth ? "<small>Месяц открыт</small>" : ""}</th>
      <td>${amounts(openai, null)}</td><td>${amounts(gemini, null)}</td><td>${amounts(null, geminiIls)}</td>
      <td>${amounts(usd, geminiIls)}${known === 1 ? "<small>Неполный итог</small>" : ""}</td></tr>`;
  }).join("");
  const history = [...data.history].sort((a, b) => a.month.localeCompare(b.month)).slice(-6).map(item => `
    <div class="stat-line">
      <a href="/admin/costs?month=${encodeURIComponent(item.month)}"${item.month === month ? ' aria-current="page"' : ""}>${escapeHtml(monthLabel(item.month))}</a>
      <span class="cost-value"><strong>${amounts(item.known > Number(item.geminiIls !== undefined) ? item.total : null, item.geminiIls)}</strong>
        <small>${item.count ? `Учтено ${item.known} из ${item.count}` : "Нет данных"}</small></span>
    </div>`).join("");

  return `<div class="costs"><style>${costCss}</style>
    ${month === openMonth ? `<p class="muted">Месяц ещё открыт. Расходы могут измениться.</p>` : ""}
    <div class="cards cost-cards">
      <article><span class="muted">Итого за месяц</span><strong>${amounts(usdKnown ? total : null, geminiIls)}</strong><small>По инвойсам и оценкам</small></article>
      <article><span class="muted">Фактические расходы</span><strong>${amounts(usdFacts ? actual : null, geminiIls)}</strong><small>Внесено ${facts} из ${rows.length}</small></article>
    </div>
    ${known < rows.length ? `<p class="notice">Итог неполный. Учтено ${known} из ${rows.length} позиций.</p>` : ""}
    ${apis.length || data.apiHistory.some(item => item.geminiIls !== undefined || item.openai !== null || item.gemini !== null) ? `<section class="cost-apis">
      <h2>API Luden Labs</h2>
      <div class="stat-line"><span>Факт за месяц · внесено ${apiFacts} из ${apis.length}</span>
        <strong>${amounts(reported.length ? apiTotal : null, geminiIls)}</strong></div>
      ${overlaps.length ? `<p class="notice">Проверьте возможный дубль по ${overlaps.map(r => escapeHtml(r.service)).join(", ")}. В итог вошли суммы организации и других аккаунтов. Сверьте проекты и период.</p>` : ""}
      <p class="muted">Вносите стоимость запросов из отчёта по использованию API. Для первого факта Gemini в ILS используйте историю ниже.</p>
      ${apis.map(entry).join("")}
      <div class="api-trend"><table>
        <caption>Фактические расходы за 6 месяцев</caption>
        <thead><tr><th scope="col">Месяц</th><th scope="col">OpenAI, USD</th><th scope="col">Gemini, USD</th><th scope="col">Gemini, ILS</th><th scope="col">Всего</th></tr></thead>
        <tbody>${trend}</tbody>
      </table></div>
      <small>Прочерк означает, что данных нет. Итоги сгруппированы по валютам.</small>
      <details><summary>Внести данные из отчётов за несколько месяцев</summary>
        <form method="post" action="/admin/costs">
          ${hidden("api-history")}
          <p>Внесите суммы в валюте отчёта. Для Gemini заполните одно поле за месяц. Оставьте поле пустым, чтобы пропустить его. Чтобы исправить сохранённую сумму, откройте нужный месяц и измените факт в строке сервиса.</p>
          ${data.apiHistory.map(({month: period, openai, gemini, geminiIls}) => `
            <fieldset class="cost-form"><legend>${escapeHtml(monthLabel(period))}</legend>
              <label>OpenAI, USD<input name="${period}:OpenAI API" type="number" min="0" step="0.01" ${openai !== null ? `disabled value="${inputMoney(openai)}"` : ""}></label>
              <label>Gemini, USD<input name="${period}:Gemini API" type="number" min="0" step="0.01"${gemini !== null || geminiIls !== undefined ? ` disabled value="${inputMoney(gemini)}"` : ""}></label>
              <label>Gemini, ILS<input name="${period}:Gemini ILS" type="number" min="0" step="0.01"${gemini !== null || geminiIls !== undefined ? ` disabled value="${inputMoney(geminiIls)}"` : ""}></label>
            </fieldset>`).join("")}
          <button>Сохранить историю</button>
        </form>
      </details>
      <details><summary>Где посмотреть расходы</summary>
        <p>В <a href="https://platform.openai.com/usage" target="_blank" rel="noopener noreferrer">OpenAI Analytics</a> откройте Organization analytics → Spend. Выберите Luden Labs и месяц. Учтите все проекты организации, включая синхронизации.</p>
        <p>В <a href="https://console.cloud.google.com/billing/reports" target="_blank" rel="noopener noreferrer">Google Cloud Billing</a> выберите платёжный аккаунт, месяц использования, проекты и сервис Gemini API.</p>
        <p>OpenAI API и Google AI Studio входят в расходы Luden Labs. Отдельно их добавлять не нужно.</p>
      </details>
    </section>` : ""}
    <section>
      <h2>Аккаунты и расходы</h2>
      <p class="muted">Аккаунт, ответственный, сервис и оценка действуют с выбранного месяца до следующей правки. Введите сумму по инвойсам или отчёту провайдера в поле «Факт». Она заменит оценку только за выбранный месяц. Для подписок под вопросом учитываем только факт.</p>
      ${entries || '<p class="muted">За этот месяц пока нет данных.</p>'}
      <details class="cost-add"><summary>Добавить расход</summary>${editForm()}</details>
    </section>
    <div class="profile-columns">
      ${totalsSection("По сервисам", "service")}
      ${totalsSection("По ответственным", "owner")}
    </div>
    <section><h2>Последние 6 месяцев</h2>${history || '<p class="muted">История пока пуста.</p>'}</section>
  </div>`;
}

const costCss = `
.cost-apis fieldset { min-width:0; border:0; margin:0; }
.api-trend { overflow-x:auto; margin:16px 0 6px; }
.api-trend table { width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; }
.api-trend caption { text-align:left; font-weight:600; margin-bottom:8px; }
.api-trend :is(th,td) { padding:8px 4px; text-align:right; border-bottom:1px solid #8895a433; }
.api-trend th:first-child { text-align:left; }
.api-trend small { display:block; }
@media(max-width:540px) { .api-trend table { font-size:12px; } }
.costs .cost-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.costs .cost-cards article { gap: 6px; }
.costs .cost-cards strong { font-size: clamp(20px, 5vw, 32px); overflow-wrap: anywhere; }
.costs .cost-value { text-align: right; max-width: 50%; overflow-wrap: anywhere; }
.costs .cost-value small, .costs .cost-entry small { display: block; margin-top: 3px; }
.costs .cost-entry { border-top: 1px solid #e0e6ef; }
.costs summary { cursor: pointer; padding: 12px 0; }
.costs .cost-entry-heading { display: inline-flex; vertical-align: middle; width: calc(100% - 24px); justify-content: space-between; gap: 10px; overflow-wrap: anywhere; }
.costs .cost-entry-heading > :first-child { min-width: 0; }
.costs .cost-entry-heading .cost-value { max-width: 45%; }
.costs .cost-add { margin-top: 8px; }
.costs .cost-add > summary { font-weight: 650; }
.costs .cost-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(138px, 100%), 1fr)); gap: 10px; align-items: end; padding: 4px 0 12px; }
.costs .cost-form label { display: grid; gap: 6px; min-width: 0; }
.costs .cost-form input:not([type=checkbox]) { width: 100%; min-width: 0; }
.costs .cost-stop { padding-bottom: 10px; color: inherit; }
.costs .cost-stop p { margin: 0 0 8px; }
.costs .stat-line > :first-child { overflow-wrap: anywhere; min-width: 0; }
@media (max-width: 480px) {
  .costs .cost-cards { grid-template-columns: 1fr; gap: 0; }
}
@media (prefers-color-scheme: dark) {
  .costs .cost-entry { border-color: #334155; }
}
`;
