import type { Alert } from "./alert-queue.js";

// Called only after the origin, timestamp and service-specific signature are verified.
export function museumAlert(message: string, now: number): Alert | undefined {
  const match = /^LLAdmin1 ([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}) (\d{13}) (login|all|success|error) ([a-f0-9]{8}) ([a-f0-9]{12}) (\d{1,9})$/.exec(message);
  if (!match) return;
  const [, id, time, kind, admin, network, rows] = match;
  if (Number(time) > now + 120000 || Number(time) < now - 7 * 86400000) return;
  const date = new Date(Number(time)).toLocaleString("ru-RU", {timeZone:"Europe/Moscow"});
  const login = kind === "login";
  const scope = kind === "all" ? "Все операции" : kind === "success" ? "Успешные платежи" : "Ошибки платежей";
  return {
    key: ["museum-security", kind, admin, network, id].join(":"),
    text: [
      "Museum · PROD",
      login ? "🟠 Вход администратора с нового IP" : "📥 Выгрузка Excel с транзакциями",
      ...(login ? [] : [scope + " · строк " + Number(rows).toLocaleString("ru-RU")]),
      "Администратор #" + admin + " · сеть #" + network,
      date + " МСК",
      login ? "Уточните у администратора, он ли вошёл." : "Если отчёт не запрашивали, проверьте журнал выгрузок.",
    ].join("\n"),
  };
}
