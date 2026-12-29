import { monthLabel } from "./month.js";
import { reminderTargets, targetKey, type InvoiceView } from "./invoices.js";

type Person = InvoiceView["people"][number];

export function invoiceView(data: InvoiceView, csrf: string, escapeHtml: (s: string) => string): string {
  const formFields = (action: string) =>
    `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
      <input type="hidden" name="month" value="${escapeHtml(data.month)}">
      <input type="hidden" name="action" value="${action}">`;
  const downloadUrl = (target: string) => escapeHtml(`/admin/invoices?month=${encodeURIComponent(data.month)}&download=${encodeURIComponent(target)}`);
  const peopleByLogin = new Map(data.people.map((person) => [person.login, person]));

  function personForm(person?: Person): string {
    return `<form class="invoice-form" method="post" action="/admin/invoices">
      ${formFields("person")}
      ${person ? '<input type="hidden" name="existing" value="1">' : ""}
      <label>Имя в Plane<input name="login" value="${escapeHtml(person?.login ?? "")}" required${person ? " readonly" : ""}></label>
      <label>Имя в админке<input name="name" value="${escapeHtml(person?.name ?? "")}" required></label>
      <label>ID личного чата в Telegram<input name="chat" value="${escapeHtml(person?.chat ?? "")}" inputmode="numeric" pattern="[1-9][0-9]*" placeholder="/chatid в боте"></label>
      <label>Подписки через запятую<input name="subscriptions" value="${escapeHtml(person?.subscriptions.join(", ") ?? "")}" placeholder="Любой инвойс"></label>
      <div class="invoice-actions">
        <label class="invoice-checkbox"><input type="checkbox" name="active" value="1"${person?.active === false ? "" : " checked"}> Участвует в сборе</label>
        <button>${person ? "Сохранить участника" : "Добавить участника"}</button>
      </div>
    </form>`;
  }

  const targets = reminderTargets(data.people);
  const unlinked = data.people.filter(p => p.active && p.missing.length && !p.chat);
  const names = (rows: Person[]) => rows.map(p => escapeHtml(p.name || p.login)).join(", ");
  const people = data.people.map((person) => {
    const botClass = !person.bot ? "muted" : person.bot.available ? "confirmed" : "failed";
    const started = person.bot?.startedAt;
    const botLabel = !person.chat ? "Нет ID чата" : !person.bot ? "Активация не подтверждена"
      : !person.bot.available ? "Личные сообщения недоступны"
      : started ? "Активирован · /start " + new Date(started).toLocaleDateString("ru-RU", {timeZone:"Europe/Minsk"})
      : "Личный чат подтверждён";
    const sentClass = person.sent === "Отправлено" ? "confirmed" : person.sent === "Ошибка отправки" ? "failed" : "muted";
    let status = "Всё получено";
    if (!person.active) status = "Участие приостановлено";
    else if (person.missing.length) status = "Ожидает инвойсы";
    else if (data.error) status = "Статус не подтверждён";
    return `<li class="invoice-row">
      <div class="invoice-row-title"><strong>${escapeHtml(person.name || person.login)}</strong><small>${status}</small></div>
      ${person.missing.length && person.active ? `<p>Ожидаются: ${escapeHtml(person.missing.join(", "))}</p>` : ""}
      <dl class="invoice-status">
        <div><dt>Бот в Telegram</dt><dd class="${botClass}">${botLabel}</dd></div>
        <div><dt>Напоминание за ${escapeHtml(monthLabel(data.month))}</dt>
          <dd class="${sentClass}">${escapeHtml(person.sent || "Не отправлялось")}</dd></div>
      </dl>
      <div class="invoice-actions">
        <details class="invoice-edit">
          <summary aria-label="Настроить участника ${escapeHtml(person.name || person.login)}">Настроить участника</summary>
          ${personForm(person)}
        </details>
        ${person.active && person.chat && person.missing.length && (!person.sent || person.sent === "Ошибка отправки") ? `<form method="post" action="/admin/invoices">
          ${formFields("remind")}
          <input type="hidden" name="login" value="${escapeHtml(person.login)}">
          <button type="submit" class="quiet" aria-label="Напомнить участнику ${escapeHtml(person.name || person.login)}">Напомнить</button>
        </form>` : ""}
      </div>
    </li>`;
  }).join("");

  const files = data.files.map((file) => {
    const person = peopleByLogin.get(file.login);
    const subscriptions = person?.subscriptions ?? [];
    const excluded = file.subscription === "-";
    const assigned = file.manual ? file.subscription : "";
    const options = `<option value="">Автоматически</option><option value="-"${excluded ? " selected" : ""}>Исключить из сбора</option>
      ${subscriptions.map((subscription) => `<option value="${escapeHtml(subscription)}"${assigned === subscription ? " selected" : ""}>${escapeHtml(subscription)}</option>`).join("")}`;
    const status = excluded ? "Исключён из сбора" : file.subscription || "Без привязки";
    return `<li class="invoice-row invoice-file">
      <div>
        <a href="${downloadUrl(file.id)}" download>${escapeHtml(file.name)}</a>
        <p class="muted">${escapeHtml(person?.name || file.login || "Автор неизвестен")}${file.issue > 0 ? ` · INVOICE-${file.issue}` : ""} · ${escapeHtml(status)}</p>
      </div>
      <form class="invoice-assignment" method="post" action="/admin/invoices">
        ${formFields("assign")}
        <input type="hidden" name="id" value="${escapeHtml(file.id)}">
        <label>Привязка<select name="subscription" aria-label="Привязка файла ${escapeHtml(file.name)}">${options}</select></label>
        <button type="submit">Применить</button>
      </form>
    </li>`;
  }).join("");

  return `<style>${invoiceCss}</style>
    <div class="invoices">
      <h1>Инвойсы</h1>
      ${data.error ? `<p class="notice" role="alert">${escapeHtml(data.error)}</p>` : ""}
      <p class="muted">Месяц берём из названия карточки Plane. Если даты нет, используем месяц создания карточки.</p>
      <section>
        <div class="invoice-section-title">
          <h2>Файлы за месяц</h2>
          ${data.files.some((file) => file.subscription !== "-") ? `<a href="${downloadUrl("zip")}" download>Скачать ZIP</a>` : ""}
        </div>
        ${files ? `<p class="muted invoice-hint">Файлы без привязки входят в ZIP. Исключённые файлы доступны по отдельности.</p><ul class="invoice-list">${files}</ul>` : `<p class="muted">${data.error ? "Список файлов недоступен." : "Файлов за этот месяц пока нет."}</p>`}
      </section>
      <section>
        <h2 id="recipients">Участники сбора</h2>
        <p><strong>Бот доступен у ${data.people.filter(p => p.bot?.available).length} из ${data.people.length}</strong>
          · Напоминаний за ${escapeHtml(monthLabel(data.month))} отправлено ${data.people.filter(p => p.sent === "Отправлено").length}</p>
        ${data.batch.result ? `<p role="status"><strong>Последняя ручная рассылка</strong> · ${escapeHtml(data.batch.result)}</p>` : ""}
        ${targets.length && !data.error ? `<details class="invoice-bulk">
          <summary>Напомнить всем, кто не загрузил инвойсы (${targets.length})</summary>
          <p>Получатели за ${escapeHtml(monthLabel(data.month))} · ${names(targets)}</p>
          <p class="muted">Бот ещё раз проверит Plane. Если инвойсов не хватает, сообщение придёт даже тем, кому уже напоминали.</p>
          <form method="post" action="/admin/invoices">
            ${formFields("remind-all")}
            <input type="hidden" name="revision" value="${escapeHtml(data.batch.revision)}">
            ${targets.map(p => `<input type="hidden" name="target" value="${targetKey(data.month, p)}">`).join("")}
            <button type="submit" data-loading-label="Отправляем…">Отправить напоминания (${targets.length})</button>
          </form>
        </details>` : !data.error ? '<p class="muted">Нет доступных получателей для напоминания.</p>' : ""}
        ${unlinked.length ? `<p class="muted">Без ID чата рассылку не получат: ${names(unlinked)}</p>` : ""}
        <p class="muted">Статус бота учитывает последний запуск в личке или результат отправки. Дата показывает первую записанную команду /start. Отправку подтверждает Telegram, прочтение не отслеживается.</p>
        <p class="muted">Если список подписок пуст, бот попросит загрузить все инвойсы только при отсутствии PDF. Изменения списка действуют для всех месяцев.</p>
        ${people ? `<ul class="invoice-list">${people}</ul>` : '<p class="muted">Добавьте первого участника сбора.</p>'}
        <details class="invoice-add">
          <summary>Добавить участника</summary>
          <p class="muted">Укажите имя пользователя как в Plane. ID личного чата участник может получить командой <code>/chatid</code> в боте.</p>
          ${personForm()}
        </details>
      </section>
      <section>
        <h2>Настройки рассылки</h2>
        <p class="muted">Автоматические напоминания отправляются 29-го числа в 12:00 по Минску. В коротком феврале проверка проходит 28-го. Если включить рассылку в день проверки после полудня, она начнётся в течение пяти минут.</p>
        <form class="invoice-form" method="post" action="/admin/invoices">
          ${formFields("settings")}
          <label>ID личного чата для сводки в Telegram<input name="summaryChat" value="${escapeHtml(data.summaryChat)}" inputmode="numeric" pattern="[1-9][0-9]*"></label>
          <div class="invoice-actions">
            <label class="invoice-checkbox"><input type="checkbox" name="enabled" value="1"${data.enabled ? " checked" : ""}> Автоматические напоминания</label>
            <button type="submit">Сохранить настройки</button>
          </div>
        </form>
      </section>
    </div>`;
}

const invoiceCss = `
.invoices { overflow-wrap: anywhere; }
.invoices .invoice-section-title,
.invoices .invoice-row-title,
.invoices .invoice-actions {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px 16px;
}
.invoices .invoice-section-title { justify-content: space-between; margin-bottom: 12px; }
.invoices .invoice-section-title h2 { margin: 0; }
.invoices .invoice-section-title a { font-weight: 650; }
.invoices .invoice-hint { margin: 0 0 12px; }
.invoices .invoice-list { list-style: none; padding: 0; margin: 0; }
.invoices .invoice-row { border-top: 1px solid #e0e6ef; padding: 14px 0; }
.invoices .invoice-row p { margin: 4px 0; }
.invoices .invoice-bulk { margin: 16px 0; }
.invoices .invoice-bulk summary { color: #305cb8; }
.invoices .invoice-bulk button { max-width: 100%; }
.invoices .invoice-status { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 10px 24px; margin: 12px 0; }
.invoices .invoice-status dt { font-size: .85rem; }
.invoices .invoice-status dd { margin: 3px 0 0; font-weight: 600; }
.invoices .confirmed { color: #176942; }
.invoices .failed { color: #ad3030; }
.invoices .invoice-row-title small { font-size: .875rem; }
.invoices .invoice-file {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px 24px;
  align-items: center;
}
.invoices .invoice-assignment,
.invoices .invoice-form {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 12px;
}
.invoices .invoice-form > label,
.invoices .invoice-assignment > label {
  display: grid;
  gap: 5px;
  min-width: 0;
  flex: 1 1 240px;
}
.invoices .invoice-assignment > label { flex-basis: 135px; }
.invoices .invoice-form label input:not([type="checkbox"]),
.invoices .invoice-assignment select { width: 100%; }
.invoices .invoice-checkbox {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.invoices .invoice-form .invoice-actions { flex: 1 0 100%; align-items: center; }
.invoices .invoice-actions .quiet {
  color: #305cb8;
  padding: 4px;
  font-weight: 650;
}
.invoices summary { cursor: pointer; font-weight: 650; }
.invoices .invoice-edit[open] { flex-basis: 100%; }
.invoices .invoice-add .invoice-form,
.invoices .invoice-edit .invoice-form { margin-top: 12px; }
.invoices :is(a, button, input, select, summary):focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 3px;
}
.invoices button:not(.quiet):focus-visible { outline-color: #305cb8; }
@media (max-width: 640px) {
  .invoices .invoice-status, .invoices .invoice-file { grid-template-columns: minmax(0, 1fr); }
}
@media (prefers-color-scheme: dark) {
  .invoices .confirmed { color: #7bd8a6; }
  .invoices .failed { color: #ff9a9a; }
  .invoices .invoice-row { border-color: #334155; }
  .invoices .invoice-bulk summary, .invoices .invoice-actions .quiet { color: #92b5ff; }
  .invoices button:not(.quiet):focus-visible { outline-color: #92b5ff; }
}
`;
