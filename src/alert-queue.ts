import { shouldDeliverSignal, type IncidentFeed, type Signal } from "./incident-feed.js";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type Alert = { key: string; text: string; signal?: Signal };
type Delivery = Alert & { chat: number; attempts: number };

export class AlertQueue {
  protected readonly db: Database.Database;
  private running = false;

  constructor(
    file: string,
    private readonly chats: Set<number>,
  ) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS deliveries (
      key TEXT, chat INTEGER, text TEXT NOT NULL, attempts INTEGER DEFAULT 0,
      next INTEGER NOT NULL, sent INTEGER, PRIMARY KEY(key, chat)
    )`);
  }

  feed?: IncidentFeed;

  protected enqueue(alert: Alert, now: number): number {
    if (alert.signal && !shouldDeliverSignal(alert.signal)) return 204;
    if (this.feed && alert.signal) return this.feed.accept(alert.key, alert.text, alert.signal, now);
    const insert = this.db.prepare("INSERT OR IGNORE INTO deliveries(key, chat, text, next, sent) VALUES (?, ?, ?, ?, ?)");
    const known = this.db.prepare("SELECT 1 FROM deliveries WHERE chat=? AND key GLOB ? LIMIT 1");
    this.db.transaction((item: Alert) => {
      // Keep the pseudonymous Museum journal on the existing persistent volume.
      this.db.prepare(`DELETE FROM deliveries WHERE sent <= ? AND
        (key NOT GLOB 'museum-security:*' OR sent <= ?)`).run(now - 30 * 60_000, now - 90 * 86400000);
      for (const chat of this.chats) {
        // Keys are strictly validated before enqueue. Match the same administrator
        // and network, across restarts. An export must never suppress a new IP.
        const repeated = item.key.startsWith("museum-security:login:") &&
          !!known.get(chat, item.key.slice(0, item.key.lastIndexOf(":") + 1) + "*");
        const text = repeated ? item.text.replace("с нового IP", "с известного IP") : item.text;
        insert.run(item.key, chat, text, now, repeated ? now : null);
      }
    })(alert);
    return 202;
  }

  async flush(send: (chat: number, text: string) => Promise<unknown>, now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const pending = this.db
        .prepare("SELECT * FROM deliveries WHERE sent IS NULL AND next <= ? ORDER BY next, rowid LIMIT 10")
        .all(now) as Delivery[];
      for (const { key, chat, text, attempts } of pending) {
        if (!this.chats.has(chat)) {
          this.db.prepare("DELETE FROM deliveries WHERE key = ? AND chat = ?").run(key, chat);
          continue;
        }
        try {
          await send(chat, text);
        } catch {
          if (attempts >= 9 && !key.startsWith("museum-security:")) {
            this.db.prepare("DELETE FROM deliveries WHERE key = ? AND chat = ?").run(key, chat);
            console.error("Alert delivery abandoned after 10 attempts");
            continue;
          }
          const retry = now + Math.min(30_000 * 2 ** attempts, 900_000);
          this.db
            .prepare("UPDATE deliveries SET attempts = attempts + 1, next = ? WHERE key = ? AND chat = ?")
            .run(retry, key, chat);
          console.warn("Alert delivery failed, retry scheduled");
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
