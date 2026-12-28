import Database from "better-sqlite3";
import { alertView } from "./alert-view.js";

const minute = 60000,
  hour = 60 * minute;
export type Signal = {
  group: string;
  kind: string;
  label: string;
  test: boolean;
  time: number;
  resolved?: boolean;
};
type Card = {
  id: number;
  chat: number;
  family: string;
  kind: string;
  raw: string;
  label: string;
  opened: number;
  updated: number;
  closed: number | null;
  message: number | null;
  revision: number;
  repeats: number;
  attempts: number;
  due: number | null;
};
type Delivery = (
  chat: number,
  view: ReturnType<typeof alertView>,
  edit: number | null,
  silent: boolean,
) => Promise<number | { id: number; verified: boolean }>;
const wait = (kind: string) =>
  kind === "NETWORK_TX_GB" ? 15 * minute : ["CPU_USAGE", "MEMORY_USAGE_GB"].includes(kind) ? 5 * minute : 0;
// Only signals with an explicit matching recovery may be held.
const grace = (kind: string) => kind === "Deployment.crashed" || kind === "critical" ? minute : 0;
const critical = (kind: string) =>
  ["Deployment.crashed", "Deployment.oom_killed", "Deployment.failed", "fatal", "critical"].includes(kind);
const traffic = (kind: string) => ["auth", "source", "surge", "distributed"].includes(kind);
const allowed = (kind: string) => critical(kind) || traffic(kind);
const day = 24 * hour;
// Daily reporting window starts at 09:00 Moscow (06:00 UTC).
const period = (now: number) => Math.floor((now - 6 * hour) / day) * day + 6 * hour;
export const shouldDeliverSignal = (signal: Signal) =>
  !signal.test && (allowed(signal.kind) || (signal.kind === "normal" && signal.resolved === true));
const stamp = (ms: number) =>
  new Date(ms).toLocaleString("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
export class IncidentFeed {
  private db: Database.Database;
  private busy = false;
  private sending = new Set<number>();
  constructor(
    file: string,
    private chats: Set<number>,
  ) {
    this.db = new Database(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT, chat INTEGER, family TEXT, kind TEXT,
        raw TEXT, label TEXT, opened INTEGER, updated INTEGER, closed INTEGER,
        message INTEGER, revision INTEGER DEFAULT 1, repeats INTEGER DEFAULT 1,
        due INTEGER, attempts INTEGER DEFAULT 0, priority INTEGER
      );
      CREATE INDEX IF NOT EXISTS lookup_card ON cards(chat,family,kind);
      CREATE INDEX IF NOT EXISTS due_card ON cards(due);
      CREATE TABLE IF NOT EXISTS quiet (
        chat INTEGER, bucket INTEGER, family TEXT, kind TEXT, label TEXT,
        count INTEGER, resolved INTEGER, PRIMARY KEY(chat,bucket,family,kind)
      );
      CREATE TABLE IF NOT EXISTS seen (token TEXT PRIMARY KEY, expires INTEGER);
    `);
  }

  accept(token: string, raw: string, signal: Signal, now: number) {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM seen WHERE expires<=?").run(now);
      if (!this.db.prepare("INSERT OR IGNORE INTO seen VALUES (?,?)").run(token, now + 30 * minute).changes)
        return;
      for (const chat of this.chats) this.route(chat, raw, signal, now);
    })();
    return 202;
  }

  private route(chat: number, raw: string, s: Signal, now: number) {
    const { group, kind, label, time } = s;
    if (!shouldDeliverSignal(s)) return;
    if (s.resolved) {
      const rows = this.db
        .prepare("SELECT * FROM cards WHERE chat=? AND family=? AND closed IS NULL AND updated<=?")
        .all(chat, group, time) as Card[];
      for (const row of rows) {
        if (!allowed(row.kind)) continue;
        if (
          grace(row.kind) && row.repeats === 1 && row.due !== null && row.due > row.opened && time - row.opened < grace(row.kind) &&
          row.message === null && !row.attempts && !this.sending.has(row.id)
        ) {
          // Keep a closed marker so a second outage cannot hide behind the grace period.
          this.db.prepare("UPDATE cards SET closed=?,due=NULL,revision=revision+1 WHERE id=?")
            .run(time, row.id);
        } else if (
          wait(row.kind) &&
          time - row.opened < wait(row.kind) &&
          row.message === null &&
          !row.attempts &&
          !this.sending.has(row.id)
        ) {
          this.db.prepare("DELETE FROM cards WHERE id=?").run(row.id);
        } else {
          this.db
            .prepare("UPDATE cards SET closed=?, revision=revision+1,due=?,attempts=0 WHERE id=?")
            .run(time, now, row.id);
        }
      }
      return;
    }
    const last = this.db
      .prepare("SELECT * FROM cards WHERE chat=? AND family=? AND kind=? ORDER BY id DESC LIMIT 1")
      .get(chat, group, kind) as Card | undefined;
    const repeat = 30 * minute;
    if (last && time < (last.closed ?? last.updated)) return;
    if (traffic(kind)) {
      // Count accepted signals, never sum overlapping request windows.
      this.db.prepare(`INSERT INTO quiet(chat,bucket,family,kind,label,count,resolved)
        VALUES (?,?,?,?,?,1,0) ON CONFLICT(chat,bucket,family,kind)
        DO UPDATE SET count=count+1`).run(chat, period(now), group, kind, label);
    }
    if (
      last &&
      time >= last.updated &&
      last.closed === null &&
      (time - last.opened < repeat || (wait(kind) && last.closed === null))
    ) {
      if (wait(kind)) return;
      this.db
        .prepare(
          `UPDATE cards SET raw=?,updated=?,closed=NULL,revision=revision+1,
        repeats=repeats+1,due=?,attempts=0 WHERE id=?`,
        )
        .run(raw, time, now, last.id);
      return;
    }
    const recentRecovery = last?.closed != null && time - last.closed < 10 * minute;
    this.db
      .prepare(
        `INSERT INTO cards(chat,family,kind,raw,label,opened,updated,due,priority)
      VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        chat,
        group,
        kind,
        raw,
        label,
        time,
        time,
        Math.max(now, time + wait(kind), recentRecovery ? now : time + grace(kind)),
        critical(kind) || kind === "distributed" ? 2 : 1,
      );
  }

  private summaryText(chat: number, current: number) {
    const previous = current - day;
    const marker = this.db.prepare("SELECT label FROM quiet WHERE chat=? AND bucket=? AND kind='start'")
      .get(chat, previous) as { label: string } | undefined;
    if (!marker) return;
    const rows = this.db.prepare("SELECT kind,label,count FROM quiet WHERE chat=? AND bucket=? AND kind IN ('auth','source','surge','distributed') ORDER BY family,kind")
      .all(chat, previous) as { kind: string; label: string; count: number }[];
    const count = (...kinds: string[]) => rows.reduce((n,r) => n + (kinds.includes(r.kind) ? r.count : 0), 0);
    const services = new Map<string, number>();
    for (const r of rows) services.set(r.label, (services.get(r.label) ?? 0) + r.count);
    return [
      "📊 Мониторинг трафика · PROD",
      stamp(Number(marker.label)) + " – " + stamp(current) + " МСК",
      ...(rows.length ? [
        "Срабатываний за период",
        "Отказы доступа 401/403 · " + count("auth"),
        "Активность одного IP · " + count("source"),
        "Всплески запросов · " + count("surge", "distributed") + ", из них с многих IP · " + count("distributed"),
        "",
        "Сервисы с наибольшим числом сигналов",
        ...[...services].sort((a,b) => b[1]-a[1]).slice(0,3).map(([name,n]) => name + " (" + n + ")"),
      ] : ["Сигналов о превышении порогов не поступало.",
        "Сервисы сообщают только об отклонениях. Доступность всех датчиков не подтверждена."]),
    ].join("\n");
  }

  private summaryCards(chat: number, bucket: number) {
    return this.db.prepare(`SELECT * FROM cards WHERE chat=? AND kind='traffic-summary'
      AND opened>=? AND opened<?`).all(chat, bucket, bucket + day) as Card[];
  }

  private auditState(chat: number, bucket: number) {
    return (this.db.prepare("SELECT label FROM quiet WHERE chat=? AND bucket=? AND kind='audit'")
      .get(chat, bucket) as { label: string } | undefined)?.label;
  }

  // No project names, Telegram IDs or activity counts leave the service.
  summaryHealth(chat: number, now = Date.now()) {
    const bucket = period(now);
    if (!this.chats.has(chat)) return { bucket, state: "missing" };
    const state = this.auditState(chat, bucket);
    if (state === "failed") {
      const sent = this.db.prepare(`SELECT 1 FROM cards WHERE chat=? AND kind='summary-warning' AND label='verified'
        AND opened>=? AND opened<? AND message>0`).get(chat, bucket, bucket + day);
      if (sent) return { bucket, state: "reported" };
    }
    return { bucket, state: state ?? "pending" };
  }

  private lastAudit?: number;
  private audit(now: number, afterDelivery: boolean) {
    const bucket = period(now);
    if (now < bucket + 5 * minute || this.lastAudit === bucket) return;
    this.db.transaction(() => {
      for (const chat of this.chats) {
        if (this.auditState(chat, bucket)) continue;
        const expected = this.summaryText(chat, bucket);
        const rows = this.summaryCards(chat, bucket);
        const row = rows[0];
        if (!afterDelivery) {
          if (expected && !row) {
            this.db.prepare(`INSERT INTO cards(chat,family,kind,raw,label,opened,updated,due,priority)
              VALUES (?,'traffic-summary','traffic-summary',?,'PROD',?,?,?,3)`).run(chat,expected,now,now,now);
          } else if (expected && rows.length === 1 && row.message === null && row.raw === expected) {
            this.db.prepare("UPDATE cards SET due=?,priority=3 WHERE id=?").run(now, row.id);
          }
          continue;
        }
        // The first install has no preceding window. The independent check still
        // treats a missing window on a scheduled day as a failure.
        const initial = !expected && !row && !this.db.prepare(
          "SELECT 1 FROM cards WHERE chat=? AND kind='traffic-summary' LIMIT 1").get(chat);
        const reason = !expected ? "Нет счётчиков за предыдущий период."
          : rows.length > 1 ? "В журнале несколько сводок за один период."
          : !row?.message ? "Telegram не подтвердил доставку. Бот повторит отправку."
          : row.label !== "verified" ? "Не совпал текст или получатель в ответе Telegram."
          : row.raw !== expected ? "Содержимое сводки расходится со счётчиками."
          : "";
        const state = initial ? "initial" : reason ? "failed" : "ok";
        if (state === "failed") {
          const text = "⚠️ SENTRY · Проверьте сводку трафика\n" + stamp(bucket) + " МСК\n" + reason;
          this.db.prepare(`INSERT INTO cards(chat,family,kind,raw,label,opened,updated,due,priority)
            VALUES (?,'summary-warning','summary-warning',?,'PROD',?,?,?,3)`).run(chat,text,now,now,now);
        }
        this.db.prepare("INSERT INTO quiet VALUES (?,?,'','audit',?,0,0)").run(chat,bucket,state);
        console.info("Traffic summary audit", state);
      }
    })();
    if (afterDelivery) this.lastAudit = bucket;
  }

  private lastBucket?: number;
  private summarize(now: number) {
    const bucket = period(now);
    if (this.lastBucket === bucket) return;
    this.db.transaction(() => {
      const current = bucket;
      for (const chat of this.chats) {
        // A persistent marker means a quiet day is distinguishable from first startup.
        this.db.prepare("INSERT OR IGNORE INTO quiet VALUES (?,?,'','start',?,0,0)")
          .run(chat, current, String(now));
        const text = this.summaryText(chat, current);
        if (!text || this.summaryCards(chat, current).length) continue;
        this.db.prepare(`INSERT INTO cards(chat,family,kind,raw,label,opened,updated,due,priority)
          VALUES (?,'traffic-summary','traffic-summary',?,'PROD',?,?,?,0)`).run(chat,text,now,now,now);
      }
      this.db.prepare("DELETE FROM quiet WHERE bucket<?").run(current - day);
      this.db
        .prepare(
          "DELETE FROM cards WHERE due IS NULL AND updated<? AND (closed IS NOT NULL OR kind NOT IN ('CPU_USAGE','MEMORY_USAGE_GB','NETWORK_TX_GB'))",
        )
        .run(now - 7 * 24 * hour);
    })();
    this.lastBucket = bucket;
  }

  async flush(send: Delivery, now = Date.now()) {
    if (this.busy) return;
    this.busy = true;
    try {
      this.summarize(now);
      this.audit(now, false);
      const rows = this.db
        .prepare("SELECT * FROM cards WHERE due<=? ORDER BY priority DESC,due,id LIMIT 10")
        .all(now) as Card[];
      for (const row of rows) {
        if (!allowed(row.kind) && row.kind !== "traffic-summary" && row.kind !== "summary-warning") {
          if (row.message === null) this.db.prepare("DELETE FROM cards WHERE id=?").run(row.id);
          else this.db.prepare("UPDATE cards SET due=NULL WHERE id=?").run(row.id);
          continue;
        }
        if (!this.db.prepare("SELECT 1 FROM cards WHERE id=? AND revision=?").get(row.id, row.revision))
          continue;
        if (!this.chats.has(row.chat)) {
          this.db.prepare("DELETE FROM cards WHERE id=?").run(row.id);
          continue;
        }
        const view = alertView(row.raw);
        if (row.repeats > 1) view.text += "\nСрабатываний с " + stamp(row.opened) + " МСК: " + row.repeats;
        if (wait(row.kind) && row.closed === null) {
          view.text += "\nЗа " + wait(row.kind) / minute + " мин Railway не сообщил о нормализации.";
        }
        if (row.closed !== null) {
          const seconds = Math.max(0, Math.floor((row.closed - row.updated) / 1000));
          const result = traffic(row.kind)
            ? "ПОТОК ЗАПРОСОВ В НОРМЕ"
            : wait(row.kind)
              ? "ПОКАЗАТЕЛЬ В НОРМЕ"
              : row.kind === "Deployment.failed"
                ? "ВЫКЛАДКА УСПЕШНА"
                : "ВОССТАНОВЛЕНО";
          if (traffic(row.kind)) {
            view.text = view.text.replace(/\n👉 [^\n]+/, "").replace(/\nВозможен [^\n]+/, "");
          }
          view.text =
            view.text.replace(/<b>(🔴|🟠|🟡)[^<]*<\/b>/, "<b>🟢 " + result + "</b>") +
            "\n" +
            stamp(row.closed) +
            " МСК · последний эпизод " +
            (seconds >= 60 ? Math.floor(seconds / 60) + " мин " : "") +
            (seconds % 60) +
            " с";
        }
        try {
          this.sending.add(row.id);
          const receipt = await send(
            row.chat,
            view,
            row.message,
            row.kind === "traffic-summary" || row.closed !== null,
          );
          const message = typeof receipt === "number" ? receipt : receipt.id;
          const label = row.kind === "traffic-summary" || row.kind === "summary-warning"
            ? (typeof receipt === "object" && receipt.verified ? "verified" : "unverified") : row.label;
          this.db
            .prepare(
              `UPDATE cards SET message=?,label=?,attempts=0,due=CASE WHEN revision=? THEN NULL ELSE due END WHERE id=?`,
            )
            .run(message, label, row.revision, row.id);
        } catch {
          this.db
            .prepare("UPDATE cards SET attempts=attempts+1,due=? WHERE id=? AND revision=?")
            .run(now + Math.min(900000, 30000 * 2 ** row.attempts), row.id, row.revision);
          console.warn("Incident delivery retry scheduled");
        } finally {
          this.sending.delete(row.id);
        }
      }
      this.audit(now, true);
    } finally {
      this.busy = false;
    }
  }
  close() {
    this.db.close();
  }
}
