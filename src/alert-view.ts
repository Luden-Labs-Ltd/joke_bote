const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const bold = (s: string) => "<b>" + escapeHtml(s) + "</b>";
const critical = "🔴 КРИТИЧНО";
const warning = "🟡 ПРЕДУПРЕЖДЕНИЕ";
const recovered = "🟢 ВОССТАНОВЛЕНО";
const demoLabel = "🧪 ПРОВЕРКА";

function heading(project: string, environment = "") {
  const env = /^prod(uction)?$/i.test(environment)
    ? "PROD"
    : environment.replace(/^🧪 ТЕСТОВЫЙ СТЕНД · /, "Тестовый стенд · ");
  return bold([project, env].filter(Boolean).join(" · "));
}

function serviceInfo(service: string, timestamp: string) {
  const time = timestamp.replace(
    /^(\d{2}\.\d{2})\.\d{4}, (\d{2}:\d{2}):\d{2} МСК$/,
    "$1 · $2 МСК",
  );
  return "<code>" + escapeHtml(service) + "</code>  ·  " + escapeHtml(time);
}

function plural(value: string, one: string, few: string, many: string) {
  const n = Number(value) % 100;
  if (n >= 11 && n <= 14) return many;
  if (n % 10 === 1) return one;
  return n % 10 >= 2 && n % 10 <= 4 ? few : many;
}

function requests(value: string) {
  return (
    bold(Number(value).toLocaleString("ru-RU")) +
    " " +
    plural(value, "запрос", "запроса", "запросов")
  );
}

// Keep the plain-text queue backwards compatible. Only provider links become buttons.
export function alertView(raw: string) {
  const lines = raw.split("\n");
  const url = lines.at(-1) ?? "";
  const button =
    /^https:\/\/railway\.com\/project\/[\w-]+(?:\/observability|\/service\/[\w-]+)?\?environmentId=[\w-]+$/.test(
      url,
    )
      ? "Открыть в Railway"
      : /^https:\/\/ludenlabs\.sentry\.io\/(?:issues|alerts)\/\d+\/$/.test(url)
        ? "Открыть в Sentry"
        : "";
  if (button) lines.pop();
  const [title, context, third, fourth, counters, source] = lines;
  const railway = /^(🚨|✅) Railway · (.+) · (.+)$/.exec(title);
  let parts: string[];
  if (railway && fourth && button === "Открыть в Railway") {
    const [, icon, project, service] = railway;
    const demo = project.startsWith("ТЕСТ · Реального сбоя нет");
    const failure = /^(Процесс завершился|Railway остановил процесс|Не удалось развернуть)/.test(
      fourth,
    );
    const level = demo
      ? demoLabel
      : icon === "✅"
        ? recovered
        : failure
          ? critical
          : warning;
    const reason = fourth
      .replace(/ · превышен порог (.+)\.$/, " выше $1")
      .replace(
        "Запуск восстановлен по данным Railway. Прошло ",
        "Процесс снова работает через ",
      )
      .replace(/\b0 мин (\d+) с\./, "$1 с.");
    parts = [
      heading(demo ? "Проверка Railway" : project, context),
      bold(level),
      "",
      escapeHtml(
        demo ? "Railway отправил тестовое уведомление. Сбоя нет." : reason,
      ),
      serviceInfo(service, third),
    ];
  } else if (counters?.startsWith("За интервал до 60 с:")) {
    const match = /запросов (\d+), источников (≥?\d+), отказов (\d+)/.exec(
      counters,
    );
    const demo = title.startsWith("🧪 ТЕСТ");
    const level = demo
      ? demoLabel
      : title.startsWith("✅")
        ? recovered
        : title.startsWith("🚨")
          ? critical
          : warning;
    const [project, service = "HTTP"] = context.split(" · ");
    parts = [heading(project, third), bold(level), ""];
    if (demo) {
      parts.push(
        "Сервис отправил тестовое уведомление в группу SENTRY. Атаки нет.",
      );
    } else if (level === recovered) {
      parts.push("Две минуты подряд трафик оставался в норме.");
    } else if (match) {
      const [, total, ips, denied] = match;
      const hits = source?.match(/ · (\d+) /)?.[1];
      if (title.includes("401/403")) {
        if(hits) parts[1]=bold("🟠 СЕРИЯ ОТКАЗОВ");
        parts.push(
          hits
            ? `За минуту сервер отклонил ${requests(hits)} с одного IP-адреса.`
            : `За минуту сервер отклонил ${requests(denied)} из ${bold(total)}.`,
        );
        parts.push(
          hits ? "Возможное сканирование API или повторная авторизация (401/403)." :
            "Сервер запросил авторизацию или запретил доступ (401/403).",
        );
      } else if (hits) {
        parts.push(`За минуту с одного IP-адреса пришло ${requests(hits)}.`);
        if (total !== hits)
          parts.push(`Всего за это время сервер получил ${requests(total)}.`);
      } else {
        parts.push(
          level === critical ? "Возможная DDoS-атака" : "Резкий рост трафика",
        );
        const from =
          ips === "0"
            ? ""
            : ips === "≥4096"
              ? " как минимум с 4096 IP-адресов"
              : ` с ${bold(ips)} ${plural(ips, "IP-адреса", "IP-адресов", "IP-адресов")}`;
        parts.push(`За минуту сервер получил ${requests(total)}${from}.`);
      }
    } else parts.push(escapeHtml(title));
    parts.push(serviceInfo(service, fourth));
  } else if (
    title.startsWith("🚨 Sentry · ") &&
    button === "Открыть в Sentry"
  ) {
    const metric = title.endsWith("CRITICAL");
    const details = lines.slice(1);
    const project = metric
      ? details.length >= 3
        ? details.splice(1, 1)[0]
        : ""
      : details.at(-1)?.startsWith("Проект ")
        ? details.pop()?.replace(/^Проект (?=[^#])/, "")
        : "";
    const level = metric || title.endsWith("FATAL") ? critical : "🟠 ОШИБКА";
    parts = [
      heading(project || "Sentry"),
      bold(level + " · Sentry"),
      "",
      ...details.map(escapeHtml),
    ];
  } else {
    parts = [bold(title), "", ...lines.slice(1).map(escapeHtml)];
  }
  return {
    text: parts.join("\n"),
    options: {
      parse_mode: "HTML" as const,
      link_preview_options: { is_disabled: true },
      ...(button
        ? { reply_markup: { inline_keyboard: [[{ text: button, url }]] } }
        : {}),
    },
  };
}
