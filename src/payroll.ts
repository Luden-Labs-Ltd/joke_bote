import { initAuthorNames, personKey } from "./author-names.js";
import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { monthDays, nextMonth, selectedMonth } from "./month.js";

export type PayrollRow = {
  id: number;
  name: string;
  manual: boolean;
  archived: boolean;
  cleared: boolean;
  role: string | null;
  mode: "hourly" | "fixed";
  rate: number;
  hours: number;
  net: number;
  revision: string;
};

export class PayrollValidationError extends Error {
  readonly statusCode = 400;
}

export class PayrollConflictError extends Error {
  readonly statusCode = 409;
}

export class PayrollNotFoundError extends Error {
  readonly statusCode = 404;
}

const maxHourlyRate = 10_000_000;
const maxMonthlyNet = 10_000_000_000;

export function gross(net: number): number {
  return Math.round(net * 10 / 9);
}

export function invoiceAmount(net: number) {
  const before = gross(net);
  const due = Math.round(before / 100) * 100;
  return { before, due, rounding: due - before };
}

export function invoiceTotals(rows: Pick<PayrollRow, "net">[]) {
  let net = 0, before = 0, due = 0;
  for (const row of rows) {
    const amount = invoiceAmount(row.net);
    net += row.net;
    before += amount.before;
    due += amount.due;
  }
  const fee = due / 10;
  return { net, before, due, rounding: due - before, fee, surplus: due - fee - net };
}

export function workSchedule(month: string) {
  const weekdays = monthDays(month).filter(date => {
    const day = new Date(date).getUTCDay();
    return day >= 1 && day <= 5;
  }).length;
  return { weekdays, hours: weekdays * 8 };
}

export function batchRevision(rows: PayrollRow[]) {
  return createHash("sha256").update(JSON.stringify(rows.map(row => [row.revision, row.name]))).digest("hex");
}

function validateMonth(month: string): void {
  if (selectedMonth(month) !== month) throw new PayrollValidationError("Проверьте месяц выплаты.");
}

function hundredths(value: string | null, max: number, message: string): number {
  const raw = value?.trim() ?? "";
  if (!raw) return 0;
  if (!/^(?:\d{1,9}(?:[.,]\d{1,2})?|[.,]\d{1,2})$/.test(raw)) throw new PayrollValidationError(message);
  const [whole, fraction = ""] = raw.split(/[.,]/);
  const units = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (units > max) throw new PayrollValidationError(message);
  return units;
}

function parseEntry(month: string, form: URLSearchParams): Pick<PayrollRow, "mode" | "rate" | "hours" | "net"> {
  const mode = form.get("mode");
  if (mode !== "hourly" && mode !== "fixed") throw new PayrollValidationError("Выберите способ расчёта выплаты.");
  const rate = mode === "hourly"
    ? hundredths(form.get("rate"), maxHourlyRate, "Укажите ставку до 100 000 USD в час с точностью до цента.")
    : hundredths(form.get("rate"), maxMonthlyNet, "Укажите сумму до 100 000 000 USD с точностью до цента.");
  const maxHours = monthDays(month).length * 24;
  const hours = mode === "hourly"
    ? hundredths(form.get("hours"), maxHours * 100, `Укажите часы с точностью до сотых. В выбранном месяце их ${maxHours}.`)
    : 0;
  const net = mode === "hourly" ? Math.round(rate * hours / 100) : rate;
  if (net === 0 || net > maxMonthlyNet) throw new PayrollValidationError("Сумма выплаты должна быть от 0,01 до 100 000 000 USD.");
  return { mode, rate, hours, net };
}

type PayrollRecord = Omit<PayrollRow, "manual" | "archived" | "cleared" | "revision"> & {
  manual: 0 | 1;
  archived: 0 | 1;
  savedRevision: string | null;
  carriedRevision: string | null;
};

export class Payroll {
  constructor(private readonly db: Database.Database) {
    initAuthorNames(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS payroll_people (
        author_id INTEGER PRIMARY KEY REFERENCES authors(id), role TEXT NOT NULL,
        person_key TEXT NOT NULL, start_month TEXT NOT NULL, end_month TEXT
      );
      CREATE TABLE IF NOT EXISTS payroll_entries (
        author_id INTEGER NOT NULL REFERENCES authors(id), month TEXT NOT NULL,
        mode TEXT CHECK(mode IN ('hourly', 'fixed')), rate INTEGER CHECK(rate > 0),
        hours INTEGER CHECK(hours >= 0), net INTEGER CHECK(net > 0), revision TEXT NOT NULL,
        PRIMARY KEY(author_id, month),
        CHECK((mode IS NULL AND rate IS NULL AND hours IS NULL AND net IS NULL)
          OR (mode IS NOT NULL AND rate IS NOT NULL AND hours IS NOT NULL AND net IS NOT NULL))
      );
    `);
  }

  addPerson(month: string, name: string, role: string): number {
    validateMonth(month);
    name = name.trim().replace(/\s+/g, " ");
    role = role.trim().replace(/\s+/g, " ");
    if (!name || name.length > 100 || role.length > 100) {
      throw new PayrollValidationError("Укажите имя. Имя и роль могут содержать до 100 символов каждое.");
    }
    const key = personKey(name, role);
    return this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM payroll_people WHERE person_key = ? AND (end_month IS NULL OR end_month > ?)").get(key, month)) {
        throw new PayrollConflictError("Сотрудник с таким именем и ролью уже добавлен.");
      }
      // Keep one foreign key for payments without identifying manual staff as GitHub contributors.
      const id = Number(this.db.prepare("INSERT INTO authors(identity_key, name, hidden) VALUES (?, ?, 1)")
        .run(`payroll:${randomUUID()}`, name).lastInsertRowid);
      this.db.prepare("INSERT INTO payroll_people(author_id, role, person_key, start_month) VALUES (?, ?, ?, ?)")
        .run(id, role, key, month);
      return id;
    }).immediate();
  }

  private rows(month: string, id?: number): PayrollRow[] {
    const params = { month, start: `${month}-01`, end: `${nextMonth(month)}-01` };
    const records = this.db.prepare(`
      WITH active AS (
        SELECT DISTINCT COALESCE(profile.merged_into, profile.id) AS id
        FROM product_commits c JOIN authors profile ON profile.id = c.author_id
        WHERE date(c.committed_at, '+3 hours') >= @start AND date(c.committed_at, '+3 hours') < @end
      ), roster AS (
        SELECT a.id, a.commit_name AS name, COALESCE(p.role, s.role) AS role, p.author_id IS NOT NULL AS manual,
          CASE WHEN p.author_id IS NOT NULL THEN p.start_month > @month OR (p.end_month IS NOT NULL AND p.end_month <= @month)
            ELSE a.hidden != 0 OR a.merged_into IS NOT NULL OR active.id IS NULL END AS archived
        FROM named_authors a LEFT JOIN active ON active.id = a.id
        LEFT JOIN payroll_people p ON p.author_id = a.id
        LEFT JOIN author_specialties s ON s.author_id = a.id
      )
      SELECT a.id, a.name, a.role, a.manual, a.archived,
        COALESCE(saved.mode, carry.mode, 'hourly') AS mode,
        COALESCE(saved.rate, carry.rate, 0) AS rate,
        COALESCE(saved.hours, 0) AS hours, COALESCE(saved.net, 0) AS net,
        saved.revision AS savedRevision, carry.revision AS carriedRevision
      FROM roster a
      LEFT JOIN payroll_entries saved ON saved.author_id = a.id AND saved.month = @month
      LEFT JOIN payroll_entries carry ON saved.net IS NULL AND carry.author_id = a.id AND carry.month = (
        SELECT prior.month FROM payroll_entries prior
        WHERE prior.author_id = a.id AND prior.month < @month AND prior.net IS NOT NULL
        ORDER BY prior.month DESC LIMIT 1
      )
      WHERE (a.archived = 0 OR saved.net IS NOT NULL)
      ${id === undefined ? "" : "AND a.id = @id"}
      ORDER BY archived, a.name COLLATE NOCASE, a.id
    `).all(id === undefined ? params : { ...params, id }) as PayrollRecord[];

    return records.map(({ archived, savedRevision, carriedRevision, ...row }) => ({
      ...row,
      manual: Boolean(row.manual),
      archived: Boolean(archived),
      cleared: savedRevision !== null && !row.net,
      revision: `${month}:${row.id}:${archived}:${savedRevision ?? ""}:${carriedRevision ?? ""}`,
    }));
  }

  list(month: string): PayrollRow[] {
    validateMonth(month);
    return this.rows(month);
  }

  private writeEntry(month: string, id: number, entry: ReturnType<typeof parseEntry> | null) {
    this.db.prepare(`
      INSERT INTO payroll_entries(author_id, month, mode, rate, hours, net, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(author_id, month) DO UPDATE SET
        mode = excluded.mode, rate = excluded.rate, hours = excluded.hours,
        net = excluded.net, revision = excluded.revision
    `).run(id, month, entry?.mode ?? null, entry?.rate ?? null, entry?.hours ?? null, entry?.net ?? null, randomUUID());
  }

  calculateAll(month: string, form: URLSearchParams): number {
    validateMonth(month);
    return this.db.transaction(() => {
      const rows = this.rows(month);
      if (form.get("batchRevision") !== batchRevision(rows)) {
        throw new PayrollConflictError("Список или ставки изменились. Обновите страницу и повторите расчёт.");
      }
      const { hours } = workSchedule(month);
      let count = 0;
      for (const row of rows) {
        if (row.archived) continue;
        const key = `edit-${row.id}`;
        const edited = form.has(key);
        if (!edited && (row.net || !row.rate || row.cleared)) continue;
        const values = edited ? new URLSearchParams(form.get(key)!) : new URLSearchParams({
          mode: row.mode, rate: (row.rate / 100).toFixed(2), hours: String(hours),
        });
        try {
          this.writeEntry(month, row.id, parseEntry(month, values));
        } catch (error) {
          if (error instanceof PayrollValidationError) {
            throw new PayrollValidationError(`${row.name}. ${error.message} Расчёт отменён для всех.`);
          }
          throw error;
        }
        count++;
      }
      return count;
    }).immediate();
  }

  save(month: string, id: number, form: URLSearchParams): void {
    validateMonth(month);
    if (!Number.isSafeInteger(id) || id < 1) throw new PayrollValidationError("Проверьте сотрудника.");
    const action = form.get("action");
    if (action !== "save" && action !== "clear" && action !== "archive") throw new PayrollValidationError("Проверьте действие.");
    const revision = form.get("revision");
    if (!revision) throw new PayrollValidationError("Обновите страницу выплаты.");

    this.db.transaction(() => {
      const [row] = this.rows(month, id);
      if (!row) throw new PayrollNotFoundError("Сотрудник не найден за выбранный месяц.");
      if (row.revision !== revision) throw new PayrollConflictError("Выплата изменилась. Обновите страницу и повторите действие.");
      if (action === "archive") {
        if (!row.manual || row.archived) throw new PayrollValidationError("Можно убрать только добавленного вручную сотрудника.");
        this.db.prepare("UPDATE payroll_people SET end_month = ? WHERE author_id = ?").run(month, id);
        return;
      }
      if (row.archived && action === "save") throw new PayrollConflictError("Выплата сотрудника находится в архиве.");
      if (action === "clear" && row.net === 0) return;

      // Retain the revision when clearing so a form from before the first save stays stale.
      const entry = action === "save" ? parseEntry(month, form) : null;
      this.writeEntry(month, id, entry);
    }).immediate();
  }
}
