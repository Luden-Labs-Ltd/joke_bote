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
) => Promise<number>;
const wait = (kind: string) =>
  kind === "NETWORK_TX_GB" ? 15 * minute : ["CPU_USAGE", "MEMORY_USAGE_GB"].includes(kind) ? 5 * minute : 0;
// Only signals with an explicit matching recovery may be held.
const grace = (kind: string) => kind === "Deployment.crashed" || kind === "critical" ? minute : 0;
const critical = (kind: string) =>
  ["distributed", "Deployment.crashed", "Deployment.oom_killed", "fatal", "critical"].includes(kind);
const stamp = (ms: number) =>
  new Date(ms).toLocaleString("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
const names: Record<string, string> = {
  "Deployment.crashed": "сбой процесса",
  "Deployment.oom_killed": "нехватка памяти",
  "Deployment.failed": "ошибка выкладки",
  "VolumeAlert.triggered": "заполнение диска",
  "Monitor.triggered": "нагрузка",
  CPU_USAGE: "CPU",
  MEMORY_USAGE_GB: "память",
  NETWORK_TX_GB: "исходящий трафик",
  DISK_USAGE_GB: "диск",
  auth: "отказы 401/403",
  source: "много запросов с одного IP",
  surge: "всплеск запросов",
  distributed: "возможная DDoS-атака",
  error: "ошибка приложения",
  fatal: "критический сбой",
  critical: "порог ошибок",
};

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
    // Explicit signed delivery probes never represent real traffic.
    if (kind === "test") return;
    if (s.test) {
      if (s.resolved) {
        this.db.prepare("UPDATE quiet SET resolved=1 WHERE chat=? AND family=?").run(chat, group);
      } else {
        this.db
          .prepare(
            `INSERT INTO quiet VALUES(?,?,?,?,?,1,0)
          ON CONFLICT(chat,bucket,family,kind) DO UPDATE SET count=count+1,resolved=0`,
          )
          .run(chat, Math.floor(now / hour) * hour, group, kind, label);
      }
      return;
    }
    if (s.resolved) {
      const rows = this.db
        .prepare("SELECT * FROM cards WHERE chat=? AND family=? AND closed IS NULL AND updated<=?")
        .all(chat, group, time) as Card[];
      for (const row of rows) {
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
    const repeat = kind === "auth" ? 6 * hour : 30 * minute;
    if (last && time < (last.closed ?? last.updated)) return;
    if (
      last &&
      time >= last.updated &&
      (kind === "auth" || last.closed === null) &&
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
        critical(kind) ? 2 : 1,
      );
  }

  private lastBucket?: number;
  private summarize(now: number) {
    const bucket = Math.floor(now / hour) * hour;
    if (this.lastBucket === bucket) return;
    this.db.transaction(() => {
      for (const chat of this.chats) {
        const rows = this.db
          .prepare(
            `SELECT label,kind,sum(count) AS n,min(resolved) AS done,min(bucket) AS start
          FROM quiet WHERE chat=? AND bucket<? GROUP BY label,kind ORDER BY n DESC,label`,
          )
          .all(chat, bucket) as { label: string; kind: string; n: number; done: number; start: number }[];
        if (!rows.length) continue;
        const start = Math.min(...rows.map((r) => r.start));
        const lines = ["🧪 Тестовые стенды · сводка", stamp(start) + " — " + stamp(bucket) + " МСК"];
        let used = 0;
        for (const r of rows) {
          const line = (r.done ? "✅ " : "• ") + r.label + " · " + (names[r.kind] ?? "событие") + " ×" + r.n;
          if (lines.join("\n").length + line.length > 3200) break;
          lines.push(line);
          used++;
        }
        if (used < rows.length) lines.push("Ещё групп событий: " + (rows.length - used));
        this.db
          .prepare(
            `INSERT INTO cards(chat,family,kind,raw,label,opened,updated,due,priority)
          VALUES(?,'digest','digest',?,'',?,?,?,0)`,
          )
          .run(chat, lines.join("\n"), now, now, now);
      }
      this.db.prepare("DELETE FROM quiet WHERE bucket<?").run(bucket);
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
      const rows = this.db
        .prepare("SELECT * FROM cards WHERE due<=? ORDER BY priority DESC,due,id LIMIT 10")
        .all(now) as Card[];
      for (const row of rows) {
        if (!this.db.prepare("SELECT 1 FROM cards WHERE id=? AND revision=?").get(row.id, row.revision))
          continue;
        if (!this.chats.has(row.chat)) {
          this.db.prepare("DELETE FROM cards WHERE id=?").run(row.id);
          continue;
        }
        const view = alertView(row.raw);
        if (row.kind === "auth" && row.raw.includes("Источник #")) {
          view.text += "\nПроверьте повторные обращения к защищённым разделам в HTTP-логах.";
        }
        if (row.repeats > 1) view.text += "\nСрабатываний с " + stamp(row.opened) + " МСК: " + row.repeats;
        if (wait(row.kind) && row.closed === null) {
          view.text += "\nЗа " + wait(row.kind) / minute + " мин Railway не сообщил о нормализации.";
        }
        if (row.closed !== null) {
          const seconds = Math.max(0, Math.floor((row.closed - row.updated) / 1000));
          const result = ["auth", "distributed", "source", "surge"].includes(row.kind)
            ? "ПОТОК ЗАПРОСОВ В НОРМЕ"
            : wait(row.kind)
              ? "ПОКАЗАТЕЛЬ В НОРМЕ"
              : row.kind === "Deployment.failed"
                ? "ВЫКЛАДКА УСПЕШНА"
                : "ВОССТАНОВЛЕНО";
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
          const message = await send(
            row.chat,
            view,
            row.message,
            row.kind === "digest" || row.closed !== null,
          );
          this.db
            .prepare(
              `UPDATE cards SET message=?,attempts=0,due=CASE WHEN revision=? THEN NULL ELSE due END WHERE id=?`,
            )
            .run(message, row.revision, row.id);
        } catch {
          this.db
            .prepare("UPDATE cards SET attempts=attempts+1,due=? WHERE id=? AND revision=?")
            .run(now + Math.min(900000, 30000 * 2 ** row.attempts), row.id, row.revision);
          console.warn("Incident delivery retry scheduled");
        } finally {
          this.sending.delete(row.id);
        }
      }
    } finally {
      this.busy = false;
    }
  }
  close() {
    this.db.close();
  }
}
