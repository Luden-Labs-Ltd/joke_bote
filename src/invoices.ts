import { Costs } from "./costs.js";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { archive, board, maxPdf, pdfName, type Attachment, type PlaneInvoices } from "./invoice-plane.js";
import { currentMonth, monthDays, monthLabel, selectedMonth } from "./month.js";

type Person = { login: string; name: string; subscriptions: string[]; active: boolean; chat: string };
type ChatState = { startedAt: string | null; available: number };
type Row = Person & { bot: ChatState | null; missing: string[]; sent: string };
type FileRow = Attachment & { subscription: string; manual?: boolean };
type Batch = { revision: string; result: string };
export function reminderTargets(people: Row[]) {
  return people.filter(p => p.active && p.chat && p.missing.length && p.sent !== "Отправляется");
}

export function targetKey(month: string, p: Row) {
  return createHash("sha256").update(JSON.stringify([month, p.login, p.chat, p.sent])).digest("hex");
}

export type InvoiceView = {
  batch: Batch;
  month: string; people: Row[]; files: FileRow[]; error: string; enabled: boolean; summaryChat: string;
};
type Send = (chat: string, text: string) => Promise<unknown>;
const defaults: [string, string, string[]][] = [
  ["kirsvano", "Ваня", []], ["vizachem", "Влад", ["Claude"]],
  ["CharricK", "Максим", ["Claude", "Codex"]],
  ["asha.171523", "Наталья", ["Magnific", "Syntx", "CapCut", "ElevenLabs"]],
  ["shuminskiy23", "Nick", []], ["filverem", "Филипп", []], ["byreham", "Миша", []],
];

function normalize(text: string) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function chatId(value: string) {
  if (value && (!/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value)))) throw new Error("Укажите ID личного чата.");
  return value;
}

export function dueMonth(now: Date) {
  const local = new Date(now.getTime() + 10800000);
  const month = local.toISOString().slice(0, 7);
  return local.getUTCDate() === Math.min(29, monthDays(month).length) && local.getUTCHours() >= 12 ? month : null;
}

export function invoiceMessageOptions(text: string) {
  const offset = text.indexOf("в Plane в формате PDF");
  return {
    link_preview_options: { is_disabled: true },
    entities: offset < 0 ? [] : [{ type: "text_link" as const, offset: offset + 2, length: 5, url: board }],
  };
}

export class Invoices {
  readonly costs: Costs;
  private db: Database.Database;
  private running = false;
  private downloading = false;
  private queue = Promise.resolve();
  constructor(path: string, private plane: Pick<PlaneInvoices, "files" | "members" | "pdf" | "upload">, private send: Send) {
    this.db = new Database(path);
    this.costs = new Costs(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS telegram_files(id TEXT PRIMARY KEY, login TEXT, month TEXT, digest TEXT, service TEXT);
      CREATE TABLE IF NOT EXISTS reminder_batches(month TEXT PRIMARY KEY, revision TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS private_chats(chat TEXT PRIMARY KEY, startedAt TEXT, available INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS roster(login TEXT PRIMARY KEY COLLATE NOCASE, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, enabled INTEGER, summaryChat TEXT);
      CREATE TABLE IF NOT EXISTS assignments(id TEXT PRIMARY KEY, subscription TEXT);
      CREATE TABLE IF NOT EXISTS deliveries(month TEXT, login TEXT, status TEXT, PRIMARY KEY(month,login));
    `);
    this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM settings").get()) return;
      this.db.prepare("INSERT INTO settings VALUES(1,0,'')").run();
      for (const [login, name, subscriptions] of defaults) {
        this.save({ login, name, subscriptions, active: true, chat: "" });
      }
    })();
  }

  startCostCollection(start: (db: Database.Database) => () => string) {
    return start(this.db);
  }

  recordChat(chat: string, event: "start" | "sent" | "forbidden" | "verified") {
    if (!chatId(chat)) return;
    // Historical confirmations must never override a newer Telegram event.
    this.db.prepare(`INSERT INTO private_chats(chat,startedAt,available) VALUES(?,?,?)
      ON CONFLICT(chat) DO UPDATE SET startedAt=coalesce(private_chats.startedAt,excluded.startedAt),
      available=excluded.available WHERE ?=0`)
      .run(chat, event === "start" ? new Date().toISOString() : null, Number(event !== "forbidden"), Number(event === "verified"));
  }

  private save(person: Person) {
    this.db.prepare("INSERT OR REPLACE INTO roster VALUES(?,?)").run(person.login, JSON.stringify(person));
  }

  private people(): Person[] {
    return (this.db.prepare("SELECT data FROM roster ORDER BY login").all() as {data: string}[]).map(r => JSON.parse(r.data));
  }

  private settings() {
    const row = this.db.prepare("SELECT * FROM settings WHERE id=1").get() as {enabled: number; summaryChat: string};
    return { enabled: !!row.enabled, summaryChat: row.summaryChat };
  }

  privateRecipient(login: string) {
    const person = this.people().find(p => p.login === login && p.active && p.chat);
    if (!person || !this.db.prepare("SELECT 1 FROM private_chats WHERE chat=? AND available=1").get(person.chat)) return;
    return { chat: chatId(person.chat), name: person.name };
  }

  uploader(chat: string) {
    return chat ? this.people().find(p => p.active && p.chat === chat) : undefined;
  }

  upload(chat: string, login: string, month: string, service: string, original: string, bytes: Buffer) {
    // One writer per bot process prevents duplicate month cards and simultaneous retries.
    const task = this.queue.then(async () => {
      const person = this.uploader(chat);
      if (!person || person.login !== login || selectedMonth(month) !== month ||
          !(person.subscriptions.length ? person.subscriptions.includes(service) : service === "") ||
          bytes.length > maxPdf || bytes.subarray(0,5).toString() !== "%PDF-" ||
          !bytes.subarray(-2048).includes("%%EOF")) throw Error("Invalid invoice");
      const digest = createHash("sha256").update(bytes).digest("hex");
      const previous = this.db.prepare("SELECT id FROM telegram_files WHERE login=? AND month=? AND digest=?")
        .all(login,month,digest) as {id:string}[];
      if (previous.length && (await this.plane.files(month)).some(file => previous.some(row => row.id === file.id))) return false;
      const clean = (s:string) => s.replace(/[^\p{L}\p{N}_-]+/gu,"_").slice(0,28);
      const name = [month,clean(person.name),clean(service || original.replace(/\.pdf$/i,"")),digest.slice(0,10)].join("_")+".pdf";
      await this.plane.upload(month,name,bytes,id => {
        this.db.prepare("INSERT INTO telegram_files VALUES(?,?,?,?,?)").run(id,login,month,digest,service);
      });
      return true;
    });
    this.queue = task.then(()=>{},()=>{});
    return task;
  }

  async view(month: string): Promise<InvoiceView> {
    let source: Attachment[] = [];
    let error = "";
    try { source = await this.plane.files(month); }
    catch { error = "Не удалось получить данные Plane. Проверьте INVOICE_PLANE_API_KEY и доступ к проекту. Напоминания приостановлены."; }
    const people = this.people();
    const assigned = this.db.prepare("SELECT subscription FROM assignments WHERE id=?");
    const origin = this.db.prepare("SELECT login, service FROM telegram_files WHERE id=?");
    const files = source.map(file => {
      const uploaded = origin.get(file.id) as {login:string; service:string} | undefined;
      if (uploaded) file = {...file,login:uploaded.login};
      const manual = assigned.get(file.id) as {subscription: string} | undefined;
      const services = people.find(p => p.login === file.login)?.subscriptions ?? [];
      const matches = services.filter(s => normalize(file.name.replace(/\.pdf$/i, "")).includes(normalize(s)));
      const override = manual && (manual.subscription === "-" || services.includes(manual.subscription));
      return { ...file, manual: !!override, subscription: override ? manual.subscription : uploaded ? uploaded.service : matches.length === 1 ? matches[0] : "" };
    });
    const status = this.db.prepare("SELECT status FROM deliveries WHERE month=? AND login=?");
    const chats = this.db.prepare("SELECT startedAt, available FROM private_chats WHERE chat=?");
    const rows = people.map(p => {
      const own = files.filter(f => f.login === p.login && f.subscription !== "-");
      const missing = p.subscriptions.length ? p.subscriptions.filter(s => !own.some(f => f.subscription === s))
        : own.length ? [] : ["Все инвойсы за месяц"];
      const delivery = status.get(month, p.login) as {status: string} | undefined;
      const bot = chats.get(p.chat) as ChatState | undefined;
      return { ...p, bot: bot ?? null, missing: error ? [] : missing, sent: delivery?.status ?? "" };
    });
    const batch = this.db.prepare("SELECT revision, result FROM reminder_batches WHERE month=?").get(month) as Batch | undefined;
    return { ...this.settings(), month, files, people: rows, error, batch: batch ?? {revision: month, result: ""} };
  }

  async update(form: URLSearchParams, month: string) {
    const field = (key: string) => form.get(key)?.trim() ?? "";
    const login = field("login");
    switch (field("action")) {
      case "settings": {
        this.db.prepare("UPDATE settings SET enabled=?, summaryChat=? WHERE id=1")
          .run(Number(field("enabled") === "1"), chatId(field("summaryChat")));
        return;
      }
      case "person": {
        const name = field("name");
        const chat = chatId(field("chat"));
        const subscriptions = field("subscriptions").split(",").map(s => s.trim()).filter(Boolean);
        if (!login || !name || name.length > 80 || login.length > 100 || subscriptions.length > 20 ||
            subscriptions.some(s => !normalize(s) || s.length > 60) ||
            new Set(subscriptions.map(normalize)).size !== subscriptions.length) throw new Error("Проверьте имя и список подписок.");
        if (field("existing") !== "1") {
          const members = await this.plane.members().catch(() => { throw new Error("Не удалось проверить состав проекта в Plane."); });
          if (![...members.values()].includes(login)) throw new Error("Укажите точное отображаемое имя участника проекта invoice в Plane.");
        }
        const roster = this.people();
        if (field("existing") === "1" ? !roster.some(p => p.login === login) : roster.some(p => p.login.toLowerCase() === login.toLowerCase())) {
          throw new Error("Проверьте список участников. Логин должен быть уникальным.");
        }
        if (chat && roster.some(p => p.login !== login && p.chat === chat)) throw new Error("Этот чат уже привязан к другому участнику.");
        this.save({ name, login, subscriptions, active: field("active") === "1", chat });
        return;
      }
      case "assign": {
        const id = field("id");
        const sub = field("subscription");
        const view = await this.view(month);
        const file = view.files.find(f => f.id === id);
        if (!file || (sub && sub !== "-" && !view.people.find(p => p.login === file.login)?.subscriptions.includes(sub))) {
          throw new Error("Проверьте файл и подписку.");
        }
        if (sub) this.db.prepare("INSERT OR REPLACE INTO assignments VALUES(?,?)").run(id, sub);
        else this.db.prepare("DELETE FROM assignments WHERE id=?").run(id);
        return;
      }
      case "remind-all":
        return this.remindAll(month, field("revision"), new Set(form.getAll("target")));
      case "remind": {
        const view = await this.view(month);
        const person = view.people.find(p => p.login === login);
        if (view.error || !person?.active || !person.chat || !person.missing.length) throw new Error("Напоминание недоступно. Проверьте статус и ID чата.");
        if (!await this.remind(month, person, true)) throw new Error("Не отправлено. Проверьте статус доставки и доступ бота в личке.");
        return;
      }
      default: throw new Error("Неизвестное действие.");
    }
  }

  async download(month: string, target: string) {
    if (this.downloading) throw new Error("Busy");
    this.downloading = true;
    try {
      const view = await this.view(month);
      const files = view.files.filter(f => f.subscription !== "-");
      const name = (f: Attachment, i: number) => {
        const service = view.files.find(row => row.id === f.id)?.subscription;
        return pdfName(month, view.people.find(p => p.login === f.login)?.name ?? f.login,
          service && service !== "-" ? service : f.name.replace(/\.pdf$/i, ""), i);
      };
      if (target === "zip") return { name: "Invoices-" + month + ".zip", bytes: await archive(files, f => this.plane.pdf(f), name) };
      const file = view.files.find(f => f.id === target);
      if (!file) throw new Error("Missing file");
      return { name: name(file, 1), bytes: await this.plane.pdf(file) };
    } finally { this.downloading = false; }
  }

  private async remindAll(month: string, revision: string, confirmed: Set<string>) {
    if (this.running) throw new Error("Идёт рассылка. Обновите страницу через минуту.");
    this.running = true;
    try {
      const view = await this.view(month);
      if (view.error) throw new Error(view.error);
      if (view.batch.revision !== revision || !confirmed.size) throw new Error("Обновите список получателей.");
      const targets = reminderTargets(view.people).filter(p => confirmed.has(targetKey(month, p)));
      const next = randomUUID();
      // Consume the displayed revision once, even across a restart or a second tab.
      const claim = this.db.transaction(() => {
        this.db.prepare("INSERT OR IGNORE INTO reminder_batches VALUES(?,?,?)").run(month, month, "");
        return this.db.prepare("UPDATE reminder_batches SET revision=?,result=? WHERE month=? AND revision=?")
          .run(next, "Рассылка начата, итог пока не записан.", month, revision).changes;
      });
      if (!claim()) throw new Error("Рассылка уже запущена. Обновите страницу.");
      const failed: string[] = [];
      for (const p of targets) {
        const ok = p.sent === "Отправлено"
          ? await this.sendPrivate(p.chat, this.message(month, p))
          : await this.remind(month, p, true);
        if (!ok) failed.push(p.name);
      }
      const time = new Date().toLocaleString("ru-RU", {timeZone:"Europe/Minsk", dateStyle:"short", timeStyle:"short"});
      const result = [time + " (Минск) ·", `Отправлено ${targets.length - failed.length} из ${targets.length}.`];
      if (confirmed.size > targets.length) result.push(`После проверки пропущено ${confirmed.size - targets.length}.`);
      if (failed.length) result.push("Не отправлено: " + failed.join(", ") + ".");
      this.db.prepare("UPDATE reminder_batches SET result=? WHERE month=? AND revision=?")
        .run(result.join(" "), month, next);
    } finally { this.running = false; }
  }

  private async deliver(month: string, login: string, chat: string, message: string, manual = false) {
    const claim = this.db.prepare(`INSERT INTO deliveries VALUES(?,?,'Отправляется')
      ON CONFLICT(month,login) DO UPDATE SET status='Отправляется' WHERE ?=1 AND status='Ошибка отправки'`);
    if (!claim.run(month, login, Number(manual)).changes) return false;
    const ok = await this.sendPrivate(chat, message);
    this.db.prepare("UPDATE deliveries SET status=? WHERE month=? AND login=?")
      .run(ok ? "Отправлено" : "Ошибка отправки", month, login);
    return ok;
  }

  private async sendPrivate(chat: string, message: string) {
    let ok = false;
    let forbidden = false;
    try {
      await this.send(chat, message);
      ok = true;
    } catch (error) {
      forbidden = (error as {response?: {error_code?: number}} | null)?.response?.error_code === 403;
    }
    if (ok || forbidden) this.recordChat(chat, ok ? "sent" : "forbidden");
    return ok;
  }

  private remind(month: string, p: Row, manual = false) {
    return this.deliver(month, p.login, p.chat, this.message(month, p), manual);
  }

  private message(month: string, p: Row) {
    const label = monthLabel(month).split(" ")[0];
    const services = p.subscriptions.length ? "\nНе хватает инвойсов по подпискам: " + p.missing.join(", ") + "." : "";
    return `Привет! 👋 Напоминаю, что нужно загрузить инвойсы за ${label} по рабочим подпискам.${services}

Пришли PDF прямо сюда с подписью ${month.slice(5)}.${month.slice(0,4)} и подтверди загрузку кнопкой. Можно также загрузить инвойсы в Plane в формате PDF.

Спасибо!`;
  }

  async retryOnStart(chat: string, month = currentMonth()) {
    if (!chat || !this.settings().enabled) return;
    const person = this.people().find(p => p.active && p.chat === chat);
    if (!person || !this.db.prepare("SELECT 1 FROM deliveries WHERE month=? AND login=? AND status='Ошибка отправки'")
      .get(month, person.login)) return;
    const view = await this.view(month);
    const row = view.people.find(p => p.login === person.login && p.chat === chat);
    if (!view.error && view.enabled && row?.active && row.missing.length && row.sent === "Ошибка отправки") {
      await this.remind(month, row, true);
    }
  }

  async tick(now = new Date()) {
    const month = dueMonth(now);
    if (!month || this.running || !this.settings().enabled ||
        this.db.prepare("SELECT 1 FROM deliveries WHERE month=? AND login=''").get(month)) return;
    this.running = true;
    try {
      const view = await this.view(month);
      if (view.error || !view.enabled) return;
      const summary = ["Инвойсы за " + monthLabel(month)];
      for (const p of view.people.filter(p => p.active)) {
        if (!this.settings().enabled) return;
        if (!p.missing.length) { summary.push(p.name + " ✓"); continue; }
        const sent = p.chat && (p.sent === "Отправлено" || await this.remind(month, p));
        summary.push(p.name + ": " + p.missing.join(", ") + (sent ? " (напомнил)" : p.chat ? " (не доставлено)" : " (нет ID чата)"));
      }
      if (view.summaryChat) await this.deliver(month, "", view.summaryChat, summary.join("\n").slice(0, 4000));
      else this.db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?, '', 'Без сводки')").run(month);
    } finally { this.running = false; }
  }
}
