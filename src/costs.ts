import type Database from "better-sqlite3";
import { currentMonth, selectedMonth } from "./month.js";

type Cost = { pending: number; id: number; account: string; owner: string; service: string; estimate: number | null; actual: number | null; actualIls: number | null };
export function rowTotal(row: Cost) {
  return row.actualIls === null ? row.actual ?? (row.pending ? null : row.estimate) : null;
}

export type CostView = {
  month: string;
  rows: Cost[];
  apiHistory: { month: string; openai: number | null; gemini: number | null; geminiIls?: number }[];
  history: { month: string; total: number; known: number; count: number; geminiIls?: number }[];
};

const geminiService = "Gemini API";
const apiOwner = "Никита";
const organizationApis = [
  { service: "OpenAI API", legacyAccount: "Филипп", legacy: "OpenAI API" },
  { service: geminiService, legacyAccount: "Никита", legacy: "Google AI Studio (Gemini)" },
];
export function isOrganizationApi(row: Cost) {
  return row.account === "Luden Labs" && organizationApis.some(api => api.service === row.service);
}

function sharedApi(account: string, service: string) {
  return organizationApis.find(api => [api.legacyAccount, apiOwner].some(name => account.toLowerCase() === name.toLowerCase()) &&
    [api.legacy, api.service].some(name => name.toLowerCase() === service.toLowerCase()));
}

const initial: [string, string, string[]][] = [
  ["Никита", "Никита", ["Syntx"]],
  ["Филипп", "Филипп", ["ChatGPT Pro", "Railway"]],
  ["Влад", "Влад", ["ChatGPT Pro"]],
  ["Максим", "Максим", ["Claude Max", "ChatGPT Plus"]],
  ["Иван", "Иван", ["ChatGPT Pro"]],
  ["Наталья", "Наталья", ["Syntx", "Magnific", "ElevenLabs", "CapCut Pro"]],
  ["Luden Design", "Никита", ["ChatGPT Pro", "ElevenLabs"]],
  ["Общая инфраструктура", "Миша", ["AWS"]],
];

function minorUnits(raw: string, currency: "USD" | "ILS" = "USD") {
  if (!raw) return null;
  if (!/^\d{1,8}([.,]\d{1,2})?$/.test(raw)) throw new Error(currency === "USD" ? "Укажите сумму в USD с точностью до цента." : "Укажите сумму в ILS с точностью до агоры.");
  const [whole, fraction = ""] = raw.split(/[.,]/);
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export class Costs {
  constructor(private db: Database.Database) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS cost_versions(
          id INTEGER, month TEXT, account TEXT, owner TEXT, service TEXT, estimate INTEGER,
          removed INTEGER DEFAULT 0, PRIMARY KEY(id,month)
        );
        CREATE TABLE IF NOT EXISTS cost_actuals(
          id INTEGER, month TEXT, actual INTEGER NOT NULL, PRIMARY KEY(id,month)
        );
        CREATE TABLE IF NOT EXISTS cost_gemini_ils(
          month TEXT NOT NULL PRIMARY KEY, id INTEGER NOT NULL, actual INTEGER NOT NULL
        );
      `);
      if (!db.prepare("SELECT 1 FROM pragma_table_info('cost_versions') WHERE name='pending'").get()) {
        db.exec(`
          ALTER TABLE cost_versions ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;
          UPDATE cost_versions SET service='ChatGPT Pro', estimate=10000
            WHERE month='2026-12' AND account='Иван' AND owner='Иван' AND service='ChatGPT Plus'
              AND estimate IS NULL AND NOT EXISTS (SELECT 1 FROM cost_actuals a WHERE a.id=cost_versions.id)
              AND NOT EXISTS (SELECT 1 FROM cost_versions WHERE account='Иван' AND service='ChatGPT Pro');
          UPDATE cost_versions SET removed=1
            WHERE id=16 AND month='2026-12' AND account='Luden Labs' AND service='ChatGPT Pro'
              AND owner='Никита' AND estimate IS NULL AND NOT EXISTS (SELECT 1 FROM cost_actuals WHERE id=16);
          UPDATE cost_versions SET pending=1
            WHERE id=15 AND month='2026-12' AND account='Luden Design' AND service='ElevenLabs'
              AND estimate IS NULL AND NOT EXISTS (SELECT 1 FROM cost_actuals WHERE id=15);
        `);
      }
      db.exec("CREATE TABLE IF NOT EXISTS cost_migrations(name TEXT PRIMARY KEY)");
      if (db.prepare("INSERT OR IGNORE INTO cost_migrations VALUES ('chatgpt-100')").run().changes) {
        db.exec(`UPDATE cost_versions SET estimate=10000
          WHERE month='2026-12' AND removed=0 AND estimate IS NULL AND
            ((account='Максим' AND service='ChatGPT Plus') OR
             (account='Luden Design' AND service='ChatGPT Pro'))`);
      }
      if (!db.prepare("SELECT 1 FROM cost_versions LIMIT 1").get()) {
        const insert = db.prepare("INSERT INTO cost_versions(id,month,account,owner,service,estimate,pending) VALUES(?,?,?,?,?,?,?)");
        let id = 0;
        for (const [account, owner, services] of initial) {
          for (const service of services) {
            const priced = service === "ChatGPT Pro" || service === "ChatGPT Plus";
            insert.run(++id, "2026-12", account, owner, service, priced ? 10000 : null, Number(account === "Luden Design" && service === "ElevenLabs"));
          }
        }
      }
      if (db.prepare("INSERT OR IGNORE INTO cost_migrations VALUES ('organization-apis')").run().changes) {
        const add = db.prepare(`
          INSERT INTO cost_versions(id,month,account,owner,service)
          SELECT (SELECT coalesce(max(id),0)+1 FROM cost_versions),'2026-12','Luden Labs',?,?
          WHERE NOT EXISTS (
            SELECT 1 FROM cost_versions WHERE account='Luden Labs' COLLATE NOCASE AND service=? COLLATE NOCASE
          )`);
        for (const {service} of organizationApis) add.run(apiOwner, service, service);
      }
      if (db.prepare("INSERT OR IGNORE INTO cost_migrations VALUES ('shared-api-billing')").run().changes) {
        this.mergeApiAccounts();
      }
      if (db.prepare("INSERT OR IGNORE INTO cost_migrations VALUES ('organization-api-owner')").run().changes) {
        db.prepare(`UPDATE cost_versions SET owner=? WHERE account='Luden Labs'
          AND service='OpenAI API' AND owner='Филипп' AND removed=0`).run(apiOwner);
      }
    })();
  }

  private mergeApiAccounts() {
    // Snapshot before retiring personal rows so later months retain their original versions.
    const periods = this.db.prepare(`SELECT month FROM cost_versions UNION SELECT month FROM cost_actuals ORDER BY month`).all() as {month:string}[];
    const snapshots = periods.map(({month}) => ({month, rows:this.rows(month)}));
    const copy = this.db.prepare("INSERT OR IGNORE INTO cost_actuals VALUES(?,?,?)");
    const version = this.db.prepare(`INSERT OR REPLACE INTO cost_versions
      (id,month,account,owner,service,estimate,pending) VALUES(?,?,?,?,?,?,?)`);
    for (const {month, rows} of snapshots) {
      for (const {service, legacyAccount, legacy} of organizationApis) {
        const org = rows.find(r => r.account === "Luden Labs" && r.service === service);
        if (!org) continue;
        const personal = rows.find(r => r.account === legacyAccount && r.service === legacy);
        if (personal && personal.actual !== null) copy.run(org.id, month, personal.actual);
        const estimate = org.estimate ?? personal?.estimate ?? null;
        const pending = personal && org.estimate === null && estimate !== null ? personal.pending : org.pending;
        const active = this.rows(month);
        const current = active.find(r => r.id === org.id)!;
        if (current.owner !== (org.owner || apiOwner) || current.estimate !== estimate || current.pending !== pending) {
          version.run(org.id, month, org.account, org.owner || apiOwner, service, estimate, pending);
        }
        if (personal && active.some(r => r.id === personal.id)) {
          this.db.prepare(`INSERT INTO cost_versions(id,month,removed) VALUES(?,?,1)
            ON CONFLICT(id,month) DO UPDATE SET removed=1`).run(personal.id,month);
        }
      }
    }
  }

  private rows(month: string): Cost[] {
    return this.db.prepare(`
      SELECT v.id,pending,account,owner,service,estimate,a.actual,i.actual AS actualIls
      FROM cost_versions v JOIN (
        SELECT id,max(month) month FROM cost_versions WHERE month<=? GROUP BY id
      ) latest USING(id,month)
      LEFT JOIN cost_actuals a ON a.id=v.id AND a.month=?
      LEFT JOIN cost_gemini_ils i ON i.id=v.id AND i.month=?
      WHERE removed=0 ORDER BY v.id
    `).all(month, month, month) as Cost[];
  }

  view(month = currentMonth()): CostView {
    const date = new Date(month + "-01T00:00:00Z");
    const apiHistory: CostView["apiHistory"] = [];
    const history: CostView["history"] = [];
    const rows = this.rows(month);
    for (let i = 0; i < 6; i++) {
      const period = date.toISOString().slice(0, 7);
      if (period < "2020-01") break;
      const items = i ? this.rows(period) : rows;
      const apis = items.filter(isOrganizationApi);
      const actual = (service: string) => apis.find(r => r.service === service)?.actual ?? null;
      const ils = apis.find(r => r.service === geminiService)?.actualIls ?? null;
      const currency = ils === null ? {} : {geminiIls: ils};
      apiHistory.unshift({month: period, openai: actual("OpenAI API"), gemini: actual(geminiService), ...currency});
      const amounts = items.map(rowTotal).filter(n => n !== null);
      history.unshift({ month: period, total: amounts.reduce((a,b) => a+b, 0),
        known: amounts.length + Number(ils !== null), count: items.length, ...currency });
      date.setUTCMonth(date.getUTCMonth() - 1);
    }
    return { month, rows, history, apiHistory };
  }

  private historyApiRow(month: string, service: string): Cost {
    const existing = this.rows(month).find(r => isOrganizationApi(r) && r.service === service);
    if (existing) return existing;
    // Backfill before the initial version only. Never reopen a stopped service.
    const first = this.db.prepare(`SELECT id,month FROM cost_versions WHERE account='Luden Labs'
      AND service=? AND removed=0 ORDER BY month LIMIT 1`).get(service) as {id:number;month:string} | undefined;
    if (!first || first.month <= month || this.db.prepare(
      "SELECT 1 FROM cost_versions WHERE id=? AND month<?").get(first.id,first.month)) {
      throw new Error(`Проверьте период действия ${service} за ${month}.`);
    }
    this.db.prepare(`INSERT INTO cost_versions(id,month,account,owner,service)
      VALUES(?,?,'Luden Labs',?,?)`).run(first.id,month,apiOwner,service);
    return this.rows(month).find(r => r.id === first.id)!;
  }

  private importApiHistory(month: string, form: URLSearchParams) {
    const periods = this.view(month).apiHistory;
    const insert = this.db.prepare("INSERT INTO cost_actuals(id,month,actual) VALUES(?,?,?)");
    const insertIls = this.db.prepare("INSERT INTO cost_gemini_ils(month,id,actual) VALUES(?,?,?)");
    let supplied = false;
    for (const period of periods) {
      for (const {service} of organizationApis) {
        const amount = minorUnits(form.get(`${period.month}:${service}`)?.trim() ?? "");
        if (amount === null) continue;
        supplied = true;
        const row = this.historyApiRow(period.month, service);
        if (row.actualIls !== null) throw new Error(`За ${period.month} уже внесён факт Gemini API в ILS.`);
        if (row.actual === amount) continue;
        if (row.actual !== null) throw new Error(`Уже внесена другая сумма за ${period.month}. Исправьте её в строке ${service}.`);
        insert.run(row.id,period.month,amount);
      }
      const ils = minorUnits(form.get(`${period.month}:Gemini ILS`)?.trim() ?? "", "ILS");
      if (ils === null) continue;
      supplied = true;
      const row = this.historyApiRow(period.month, geminiService);
      const hasUsd = this.rows(period.month).some(item => item.actual !== null &&
        (item.id === row.id || sharedApi(item.account, item.service)?.service === geminiService));
      if (hasUsd) throw new Error(`За ${period.month} уже внесён факт Gemini API в USD.`);
      if (row.actualIls === ils) continue;
      if (row.actualIls !== null) {
        throw new Error(`Уже внесена другая сумма за ${period.month}. Исправьте её в строке Gemini API.`);
      }
      insertIls.run(period.month,row.id,ils);
    }
    if (!supplied) throw new Error("Укажите хотя бы одну сумму за месяц.");
  }

  update(form: URLSearchParams) {
    const field = (key: string) => form.get(key)?.trim() ?? "";
    const month = field("month");
    const action = field("action");
    if (selectedMonth(month) !== month || !["save","remove","api-history"].includes(action)) throw new Error("Проверьте действие и месяц.");
    this.db.transaction(() => {
      if (action === "api-history") return this.importApiHistory(month, form);
      const rows = this.rows(month);
      const old = rows.find(r => r.id === Number(field("id")));
      if (!old && (field("id") || action === "remove")) throw new Error("Запись не найдена.");
      const versionEnd = old ? (this.db.prepare("SELECT min(month) AS end FROM cost_versions WHERE id=? AND month>?")
        .get(old.id, month) as {end: string | null}).end ?? "9999-12" : "9999-12";
      const hasIls = old && this.db.prepare("SELECT 1 FROM cost_gemini_ils WHERE id=? AND month>=? AND month<?")
        .get(old.id, month, versionEnd);
      if (action === "remove" && old) {
        if (hasIls || this.db.prepare("SELECT 1 FROM cost_actuals WHERE id=? AND month>=? AND month<?").get(old.id, month, versionEnd)) {
          throw new Error("За этот период есть фактические расходы. Завершите подписку после последнего инвойса.");
        }
        this.db.prepare("INSERT OR REPLACE INTO cost_versions(id,month,removed) VALUES(?,?,1)").run(old.id, month);
        return;
      }
      const account = field("account"), owner = field("owner"), service = field("service");
      if (!account || !service || [account,owner,service].some(v => v.length > 100)) throw new Error("Проверьте аккаунт, сервис и ответственного.");
      const shared = sharedApi(account, service);
      if (shared && rows.some(r => isOrganizationApi(r) && r.service === shared.service)) {
        throw new Error("Этот расход уже входит в " + shared.service + " организации Luden Labs.");
      }
      if (hasIls && (account !== "Luden Labs" || service !== geminiService)) {
        throw new Error("За этот период есть фактические расходы Gemini API в ILS.");
      }
      const estimate = minorUnits(field("estimate")), actual = minorUnits(field("actual"));
      const actualIls = minorUnits(field("actualIls"), "ILS");
      if (old?.actualIls != null && actual !== null) throw new Error(`За ${month} уже внесён факт Gemini API в ILS.`);
      if (actualIls !== null && old?.actualIls == null) throw new Error("Введите первый факт Gemini API в ILS через историю API.");
      const pending = Number(field("pending") === "1");
      const id = old?.id ?? (this.db.prepare("SELECT coalesce(max(id),0)+1 id FROM cost_versions").get() as {id:number}).id;
      if (!old || old.pending !== pending || old.account !== account || old.owner !== owner || old.service !== service || old.estimate !== estimate) {
        this.db.prepare("INSERT OR REPLACE INTO cost_versions(id,month,account,owner,service,estimate,pending) VALUES(?,?,?,?,?,?,?)")
          .run(id,month,account,owner,service,estimate,pending);
        // A backdated change may overlap a subscription added later.
        const periods = this.db.prepare("SELECT DISTINCT month FROM cost_versions WHERE month>=?").all(month) as {month:string}[];
        for (const period of periods) {
          const items = this.rows(period.month);
          const item = items.find(r => r.id === id);
          if (item && items.some(r => r.id !== id && r.account.toLowerCase() === item.account.toLowerCase() &&
              r.service.toLowerCase() === item.service.toLowerCase())) throw new Error("Этот сервис уже есть у аккаунта за " + period.month);
        }
      }
      if (actualIls !== null) this.db.prepare("UPDATE cost_gemini_ils SET actual=? WHERE id=? AND month=?").run(actualIls,id,month);
      if (actual === null) this.db.prepare("DELETE FROM cost_actuals WHERE id=? AND month=?").run(id,month);
      else this.db.prepare("INSERT OR REPLACE INTO cost_actuals VALUES(?,?,?)").run(id,month,actual);
    }).immediate();
  }
}
