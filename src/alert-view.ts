const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const bold = (s: string) => "<b>" + escapeHtml(s) + "</b>";
const critical = "🔴 КРИТИЧНО";
const warning = "🟡 ПРЕДУПРЕЖДЕНИЕ";
const recovered = "🟢 ВОССТАНОВЛЕНО";
const demoLabel = "🧪 ПРОВЕРКА";

function heading(project: string, environment = "") {
  const env = /^prod(uction)?$/i.test(environment) ? "PROD" :
    environment.replace(/^🧪 ТЕСТОВЫЙ СТЕНД · /, "Тестовый стенд · ");
  return bold([project, env].filter(Boolean).join(" · "));
}

function serviceInfo(service: string, timestamp: string) {
  const time = timestamp.replace(/^(\d{2}\.\d{2})\.\d{4}, (\d{2}:\d{2}):\d{2} МСК$/, "$1 · $2 МСК");
  return "<code>" + escapeHtml(service) + "</code>  ·  " + escapeHtml(time);
}

// Keep the plain-text queue backwards compatible. Only provider links become buttons.
export function alertView(raw: string) {
  const lines = raw.split("\n");
  const url = lines.at(-1) ?? "";
  const button = /^https:\/\/railway\.com\/project\/[\w-]+(?:\/observability|\/service\/[\w-]+)?\?environmentId=[\w-]+$/.test(url)
    ? "Открыть в Railway"
    : /^https:\/\/ludenlabs\.sentry\.io\/(?:issues|alerts)\/\d+\/$/.test(url) ? "Открыть в Sentry" : "";
  if (button) lines.pop();
  const [title, context, third, fourth, counters, source] = lines;
  const railway = /^(🚨|✅) Railway · (.+) · (.+)$/.exec(title);
  let parts: string[];
  if (railway && fourth && button === "Открыть в Railway") {
    const [, icon, project, service] = railway;
    const demo = project.startsWith("ТЕСТ · Реального сбоя нет");
    const failure = /^(Процесс завершился|Railway остановил процесс)/.test(fourth);
    const level = demo ? demoLabel : icon === "✅" ? recovered : failure ? critical : warning;
    const reason = fourth.replace(/ · превышен порог (.+)\.$/, " выше $1")
      .replace("Запуск восстановлен по данным Railway. Прошло ", "Процесс снова работает через ")
      .replace(/\b0 мин (\d+) с\./, "$1 с.");
    parts = [heading(demo ? "Проверка Railway" : project, context), bold(level),
      "", escapeHtml(demo ? "Учебный пример · " + reason : reason), serviceInfo(service, third)];
  } else if (counters?.startsWith("За интервал до 60 с:")) {
    const match = /запросов (\d+), источников (≥?\d+), отказов (\d+)/.exec(counters);
    const demo = title.startsWith("🧪 ТЕСТ");
    const level = demo ? demoLabel : title.startsWith("✅") ? recovered : title.startsWith("🚨") ? critical : warning;
    const [project, service = "HTTP"] = context.split(" · ");
    const reason = demo ? "Проверка оповещений. Атаки нет." : title.replace(/^\S+ /, "").replace(" · распределённый всплеск", "");
    parts = [heading(project, third), bold(level), "", escapeHtml(reason)];
    if (match) {
      parts.push("До 60 с  ·  Запросы " + bold(match[1]) + "  ·  Источники " + bold(match[2]));
      if (match[3] !== "0") parts.push("Отказы 401/403  " + bold(match[3]));
    } else parts.push(escapeHtml(counters));
    if (source) parts.push(escapeHtml(source));
    parts.push(serviceInfo(service, fourth));
  } else if (title.startsWith("🚨 Sentry · ") && button === "Открыть в Sentry") {
    const metric = title.endsWith("CRITICAL");
    const details = lines.slice(1);
    const project = metric ? (details.length >= 3 ? details.splice(1, 1)[0] : "") :
      details.at(-1)?.startsWith("Проект ") ? details.pop()?.replace(/^Проект (?=[^#])/, "") : "";
    const level = metric || title.endsWith("FATAL") ? critical : "🟠 ОШИБКА";
    parts = [heading(project || "Sentry"), bold(level + " · Sentry"), "", ...details.map(escapeHtml)];
  } else {
    parts = [bold(title), "", ...lines.slice(1).map(escapeHtml)];
  }
  return {
    text: parts.join("\n"),
    options: {
      parse_mode: "HTML" as const,
      link_preview_options: { is_disabled: true },
      ...(button ? { reply_markup: { inline_keyboard: [[{ text: button, url }]] } } : {}),
    },
  };
}
