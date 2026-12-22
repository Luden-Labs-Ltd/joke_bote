import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { IncomingHttpHeaders } from "node:http";
import Database from "better-sqlite3";

type Alert = { key: string; text: string };
type Delivery = Alert & { chat: number; attempts: number };

function numericId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
  if (typeof value === "string" && /^[1-9]\d{0,19}$/.test(value)) return value;
}

function label(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 100) : "";
}

// Match known symptoms locally. Never forward raw exception values, log lines or queries.
function symptom(...fields: unknown[]): string | undefined {
  const text = fields.filter((value) => typeof value === "string").map(value => value.slice(0, 1000)).join(" ");
  const status = text.match(/\b(?:http(?:\/\d\.\d)?|status(?:_code| code)?|response code)[:= ]+(4\d\d|5\d\d)\b/i)?.[1];
  if (status) {
    const meaning: Record<string, string> = {
      "401": "Запрос не прошёл авторизацию",
      "403": "Сервер запретил доступ",
      "404": "Сервер не нашёл запрошенный ресурс",
      "429": "Сервис ограничил частоту запросов",
      "502": "Шлюз получил некорректный ответ",
      "503": "Сервис временно недоступен",
      "504": "Шлюз не дождался ответа сервиса",
    };
    return `${meaning[status] ?? (status.startsWith("5") ? "Сбой на стороне сервера" : "Сервер отклонил запрос")} (HTTP ${status}).`;
  }
  if (/ECONNREFUSED/.test(text)) return "Сервис отклонил подключение.";
  if (/ECONNRESET/.test(text)) return "Соединение прервалось во время обмена данными.";
  if (/ENOTFOUND|EAI_AGAIN/.test(text)) return "Не удалось определить адрес сервера через DNS.";
  if (/timeout|timed out|ETIMEDOUT/i.test(text)) return "Операция не завершилась за отведённое время.";
  if (/out of memory|OutOfMemoryError/i.test(text)) return "Приложению не хватило памяти.";
  if (/cannot read propert|NullPointerException/i.test(text)) return "Код обратился к отсутствующему объекту.";
  if (/NetworkError|failed to fetch|network request failed/i.test(text)) return "Приложение не смогло выполнить сетевой запрос.";
  if (/SyntaxError.*JSON|JSON.*parse/i.test(text)) return "Не удалось разобрать данные в формате JSON.";
  if (/\bTypeError\b/.test(text)) return "Операция получила значение неподходящего типа (TypeError).";
  if (/\bReferenceError\b/.test(text)) return "Код обратился к недоступной переменной (ReferenceError).";
}

function metricSummary(description: unknown, query: unknown): string {
  const count = typeof description === "string" && description.match(/^(\d+) events? in the last (\d+) minutes?\b/i);
  const period = count ? `За ${count[2]} мин. зарегистрировано событий: ${count[1]}.` : "Превышен критический порог.";
  const detail = symptom(query);
  return `${period} ${detail ? "Фильтр правила: " + detail : "В сводке нет конкретной причины."}`;
}

function parseAlert(resource: string, body: Buffer): Alert | undefined {
  const payload = JSON.parse(body.toString("utf8"));
  const data = payload?.data;
  if (resource === "event_alert" && payload?.action === "triggered") {
    const event = data?.event;
    const issue = numericId(event?.issue_id);
    if (!issue || (event.level !== "fatal" && event.level !== "error")) return;
    const project = numericId(event.project);
    const exception = Array.isArray(event.exception?.values) ? event.exception.values.at(-1) : undefined;
    const summary = symptom(exception?.type, exception?.value, event.metadata?.type, event.metadata?.value,
      event.title, event.message, event.logentry?.formatted) ?? "Тип сбоя не распознан. Подробности в Sentry.";
    return {
      key: `issue:${issue}:${event.level}`,
      text: [
        `🚨 Sentry · ${event.level.toUpperCase()}`,
        label(data.triggered_rule),
        summary,
        project && `Проект #${project}`,
        `https://ludenlabs.sentry.io/issues/${issue}/`,
      ].filter(Boolean).join("\n"),
    };
  }
  if (resource === "metric_alert" && payload?.action === "critical") {
    const incident = data?.metric_alert;
    const id = numericId(incident?.id);
    const identifier = numericId(incident?.identifier);
    if (!id || !identifier) return;
    const projects = Array.isArray(incident.projects) ? incident.projects.slice(0, 5).map(label).join(", ") : "";
    return {
      key: `incident:${id}`,
      text: [
        "🚨 Sentry · CRITICAL",
        label(incident.alert_rule?.name),
        projects,
        metricSummary(data.description_text, incident.alert_rule?.query),
        `https://ludenlabs.sentry.io/alerts/${identifier}/`,
      ].filter(Boolean).join("\n"),
    };
  }
}

export class SentryAlerts {
  private readonly db: Database.Database;
  private running = false;

  constructor(file: string, private readonly secret: string, private readonly chats: Set<number>) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS deliveries (
      key TEXT, chat INTEGER, text TEXT NOT NULL, attempts INTEGER DEFAULT 0,
      next INTEGER NOT NULL, sent INTEGER, PRIMARY KEY(key, chat)
    )`);
  }

  receive(headers: IncomingHttpHeaders, body: Buffer, now = Date.now()): number {
    const signature = headers["sentry-hook-signature"];
    if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return 401;
    const digest = createHmac("sha256", this.secret).update(body).digest();
    if (!timingSafeEqual(digest, Buffer.from(signature, "hex"))) return 401;

    const resource = headers["sentry-hook-resource"];
    if (resource !== "event_alert" && resource !== "metric_alert") return 204;
    let alert;
    try {
      alert = parseAlert(resource, body);
    } catch {
      return 400;
    }
    if (!alert) return 204;
    const insert = this.db.prepare("INSERT OR IGNORE INTO deliveries(key, chat, text, next) VALUES (?, ?, ?, ?)");
    this.db.transaction((item: Alert) => {
      this.db.prepare("DELETE FROM deliveries WHERE sent <= ?").run(now - 30 * 60_000);
      for (const chat of this.chats) insert.run(item.key, chat, item.text, now);
    })(alert);
    return 202;
  }

  async flush(send: (chat: number, text: string) => Promise<unknown>, now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const pending = this.db.prepare("SELECT * FROM deliveries WHERE sent IS NULL AND next <= ? ORDER BY next LIMIT 10")
        .all(now) as Delivery[];
      for (const { key, chat, text, attempts } of pending) {
        if (!this.chats.has(chat)) {
          this.db.prepare("DELETE FROM deliveries WHERE key = ? AND chat = ?").run(key, chat);
          continue;
        }
        try {
          await send(chat, text);
        } catch {
          if (attempts >= 9) {
            this.db.prepare("DELETE FROM deliveries WHERE key = ? AND chat = ?").run(key, chat);
            console.error("Sentry alert delivery abandoned after 10 attempts");
            continue;
          }
          const retry = now + Math.min(30_000 * 2 ** attempts, 900_000);
          this.db.prepare("UPDATE deliveries SET attempts = attempts + 1, next = ? WHERE key = ? AND chat = ?")
            .run(retry, key, chat);
          console.warn("Sentry alert delivery failed, retry scheduled");
          continue;
        }
        this.db.prepare("UPDATE deliveries SET sent = ? WHERE key = ? AND chat = ?").run(now, key, chat);
      }
    } finally {
      this.running = false;
    }
  }

  close(): void {
    this.db.close();
  }
}
