import Database from "better-sqlite3";
import type { readBgu } from "./bgu-plane.js";
import { allDone, personal, summary } from "./bgu-view.js";

type Recipient = { chat: string; name: string };
type Options = {
  logins: Map<string, string>;
  managerChat: string;
  recipient: (login: string) => Recipient | undefined;
  read: () => ReturnType<typeof readBgu>;
  send: (chat: string, text: string) => Promise<unknown>;
};

export function bguConfig(value: string, managerChat: string) {
  const entries = Object.entries(JSON.parse(value));
  const logins = new Map<string, string>();
  for (const [id, login] of entries) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
        typeof login !== "string" || !login.trim() || [...logins.values()].includes(login)) {
      throw new Error("Invalid BGU mapping");
    }
    logins.set(id, login);
  }
  if (!logins.size || !/^[1-9]\d{0,15}$/.test(managerChat) || !Number.isSafeInteger(Number(managerChat))) {
    throw new Error("Invalid BGU configuration");
  }
  return { logins, managerChat };
}

export class BguDigest {
  private db: Database.Database;
  private running = false;
  constructor(path: string, private options: Options) {
    this.db = new Database(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS bgu_slots(day TEXT, hour INTEGER, PRIMARY KEY(day,hour));
      CREATE TABLE IF NOT EXISTS bgu_delivery(day TEXT, hour INTEGER, recipient TEXT, kind TEXT, status TEXT,
        PRIMARY KEY(day,hour,recipient))`);
  }

  async tick(now = new Date()) {
    const local = new Date(now.getTime() + 3 * 3600000);
    const day = local.toISOString().slice(0, 10);
    const hour = local.getUTCHours();
    if (this.running || [0, 6].includes(local.getUTCDay()) || ![10, 14, 18].includes(hour) ||
        this.db.prepare("SELECT 1 FROM bgu_slots WHERE day=? AND hour=?").get(day, hour)) return;
    this.running = true;
    try {
      const { read, send, recipient, logins, managerChat } = this.options;
      const { tasks, members } = await read();
      const roster = members.map(member => {
        const login = logins.get(member.id);
        const target = login && login === member.name ? recipient(login) : undefined;
        return { id: member.id, name: target?.name ?? member.name, chat: target?.chat };
      });
      if (roster.filter(member => member.chat).length < logins.size) {
        console.warn("BGU recipient unavailable or identity changed", {day, hour});
      }
      // Reserve before Telegram. A timeout or crash can mean the message was already received.
      const deliver = async (id: string, chat: string, kind: string, text: string) => {
        const args = [day, hour, id, kind];
        if (!this.db.prepare("INSERT OR IGNORE INTO bgu_delivery VALUES(?,?,?,?,'pending')").run(...args).changes) return;
        let status = "sent";
        try {
          await send(chat, text);
        } catch {
          status = "failed";
          console.error("BGU Telegram delivery failed", {day, hour, kind});
        }
        this.db.prepare("UPDATE bgu_delivery SET status=? WHERE day=? AND hour=? AND recipient=? AND kind=?")
          .run(status, ...args);
      };
      for (const member of roster) {
        if (!member.chat) continue;
        const text = personal(tasks, member, day, hour);
        if (text) await deliver(member.id, member.chat, "personal", text);
        else if (allDone(tasks, member, day) && this.db.prepare(
          "SELECT kind FROM bgu_delivery WHERE day=? AND recipient=? AND status='sent' AND hour<? ORDER BY hour DESC LIMIT 1"
        ).pluck().get(day, member.id, hour) === "personal") {
          await deliver(member.id, member.chat, "done", "BGU · Все задачи со сроком на сегодня закрыты. Отличная работа!");
        }
      }
      if (hour === 18) {
        if (roster.some(m => m.chat === managerChat)) {
          await deliver("manager", managerChat, "summary", summary(tasks, roster, day));
        } else console.error("BGU manager chat missing from verified roster");
      }
      this.db.prepare("INSERT OR IGNORE INTO bgu_slots VALUES(?,?)").run(day, hour);
    } finally {
      this.running = false;
    }
  }
}
