// Queued messages are plain text, including records created before this release.
// Only the final, provider-generated URL may become an inline button.
export function alertView(raw: string) {
  const lines = raw.split("\n");
  const url = lines.at(-1) ?? "";
  const button = /^https:\/\/railway\.com\/project\/[\w-]+(?:\/observability|\/service\/[\w-]+)?\?environmentId=[\w-]+$/.test(url)
    ? "Открыть в Railway"
    : /^https:\/\/ludenlabs\.sentry\.io\/(?:issues|alerts)\/\d+\/$/.test(url) ? "Открыть в Sentry" : "";
  if (button) lines.pop();
  const esc = (v: string) => v.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const bold = (v: string) => "<b>" + esc(v) + "</b>";
  const stand = (name: string) => name === "production" ? "PROD" :
    name.replace(/^🧪 ТЕСТОВЫЙ СТЕНД · /, "Тестовый стенд · ");
  const clock = (time: string) => esc(time.replace(/^(\d{2}\.\d{2})\.\d{4}, (\d{2}:\d{2}):\d{2} МСК$/, "$1 · $2 МСК"));
  const [title, context, third, fourth, counters, source] = lines;
  const railway = /^(🚨|✅) Railway · (.+)$/.exec(title);
  let parts: string[];
  if (railway && fourth && button === "Открыть в Railway") {
    const demo = railway[2].startsWith("ТЕСТ · Реального сбоя нет · ");
    const info = railway[2].replace(/^ТЕСТ · Реального сбоя нет · /, "");
    const reason = fourth.replace(/ · превышен порог (.+)\.$/, " выше $1");
    parts = [bold(demo ? "🧪 Проверка Railway" : railway[1]+" "+reason),
      ...(demo ? ["Учебный пример · "+esc(reason)] : []), "", esc(info),
      bold(stand(context))+"  ·  "+clock(third)];
  } else if (counters?.startsWith("За интервал до 60 с:")) {
    const match = /запросов (\d+), источников (≥?\d+), отказов (\d+)/.exec(counters);
    const demo = title.startsWith("🧪 ТЕСТ");
    parts = [bold(demo ? "🧪 Проверка оповещений" : title.replace(" · распределённый всплеск","")),
      esc(context), bold(stand(third))+"  ·  "+clock(fourth), ""];
    if (demo) parts.push("Атаки нет. Учебные данные за минуту");
    else parts.push("За интервал до 60 секунд");
    if (match) {
      parts.push("Запросы  "+bold(match[1])+"  ·  Источники  "+bold(match[2]));
      if (match[3] !== "0") parts.push("Отказы 401/403  "+bold(match[3]));
    } else parts.push(esc(counters));
    if (source) parts.push(esc(source));
  } else {
    parts = [bold(title), "", ...lines.slice(1).map(esc)];
  }
  return {
    text: parts.join("\n"),
    options: {
      parse_mode: "HTML" as const,
      link_preview_options: { is_disabled: true },
      ...(button ? {reply_markup: {inline_keyboard: [[{text: button, url}]]}} : {}),
    },
  };
}
