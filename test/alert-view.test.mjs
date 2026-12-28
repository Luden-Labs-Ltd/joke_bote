import test from "node:test";
import assert from "node:assert/strict";
import { alertView } from "../dist/alert-view.js";

test("Railway places the threshold first and moves only its trusted URL to a button", () => {
  const url = "https://railway.com/project/abc/observability?environmentId=def";
  const v = alertView(
    [
      "🚨 Railway · gym_support · <admin>&",
      "production",
      "22.12.2026, 21:40:41 МСК",
      "Исходящий трафик · превышен порог 0,01 ГБ.",
      url,
    ].join("\n"),
  );
  assert.equal(
    v.text,
    "<b>gym_support · PROD</b>\n<b>🟡 ПРЕДУПРЕЖДЕНИЕ</b>\n\nИсходящий трафик выше 0,01 ГБ\n<code>&lt;admin&gt;&amp;</code>  ·  22.12 · 21:40 МСК",
  );
  assert.equal(v.options.reply_markup.inline_keyboard[0][0].url, url);
});
test("test alert cannot be mistaken for an attack and keeps its environment", () => {
  const v = alertView(
    "🧪 ТЕСТ · Проверка уведомлений, атаки нет\nONROTER · api\n🧪 ТЕСТОВЫЙ СТЕНД · dev\n22.12.2026, 21:42:11 МСК\nЗа интервал до 60 с: запросов 100, источников 10, отказов 0.",
  );
  assert.match(v.text, /Атаки нет/);
  assert.match(v.text, /Тестовый стенд · dev/);
  assert.doesNotMatch(v.text, /100|источников|60 с|запросов/i);
  assert.ok(!v.options.reply_markup);
});
test("Sentry keeps the explanation and escapes markup", () => {
  const v = alertView(
    "🚨 Sentry · ERROR\n<name>\nСервис недоступен\nhttps://ludenlabs.sentry.io/issues/123/",
  );
  assert.match(v.text, /&lt;name&gt;\nСервис/);
  assert.equal(
    v.options.reply_markup.inline_keyboard[0][0].text,
    "Открыть в Sentry",
  );
  assert.ok(
    !alertView("Alert\nhttps://railway.com.example.org/project/x").options
      .reply_markup,
  );
});
test("crash and recovery have distinct levels with the project always first", () => {
  const view = (icon, reason) =>
    alertView(
      [
        icon + " Railway · ai-questions-psico · retorno-journey",
        "production",
        "22.12.2026, 21:56:00 МСК",
        reason,
        "https://railway.com/project/abc/service/api?environmentId=prod",
      ].join("\n"),
    ).text;
  assert.match(
    view("🚨", "Процесс завершился с ошибкой."),
    /^<b>ai-questions-psico · PROD<\/b>\n<b>🔴 КРИТИЧНО/,
  );
  const fixed = view(
    "✅",
    "Запуск восстановлен по данным Railway. Прошло 0 мин 1 с.",
  );
  assert.match(fixed, /🟢 ВОССТАНОВЛЕНО/);
  assert.match(fixed, /через 1 с/);
  assert.doesNotMatch(fixed, /КРИТИЧНО/);
});
test("Sentry critical metrics and fatal errors put the project above the level", () => {
  for (const input of [
    "CRITICAL\nSpike\nONROTER\n14 ошибок",
    "FATAL\nException\nТаймаут\nПроект ONROTER",
  ]) {
    const v = alertView(
      "🚨 Sentry · " + input + "\nhttps://ludenlabs.sentry.io/issues/1/",
    );
    assert.match(v.text, /^<b>ONROTER<\/b>\n<b>🔴 КРИТИЧНО/);
  }
});
test("each traffic alert explains the trigger without opaque source IDs", () => {
  const show = (title, extra = "") =>
    alertView(
      title +
        "\nExample · api\nproduction\n22.12.2026, 21:42:11 МСК\nЗа интервал до 60 с: запросов 900, источников 81, отказов 102." +
        extra,
    ).text;
  const ddos = show("🚨 Возможная DDoS-атака · распределённый всплеск");
  assert.match(ddos, /возможна DDoS-атака/);
  assert.match(ddos, /60 с или меньше · <b>900<\/b> запросов · <b>81<\/b> IP/);
  assert.match(ddos, /Отказы 401\/403 · <b>102/);
  assert.match(ddos, /Railway.*5xx/);
  assert.doesNotMatch(show("📈 Всплеск входящих запросов"), /DDoS/);
  const denied = show(
    "⚠️ Много отказов в доступе (401/403)",
    "\nИсточник #abcdef123456 · 30 отказов",
  );
  assert.match(denied, /С одного IP · <b>30<\/b> отказов/);
  assert.doesNotMatch(denied, /abcdef|источников/);
  assert.match(
    show(
      "⚠️ Высокая активность одного источника",
      "\nИсточник #abcdef123456 · 300 запросов",
    ),
    /С одного IP · <b>300/,
  );
  assert.match(show("✅ Нагрузка вернулась в норму"), /Две минуты/);
});
