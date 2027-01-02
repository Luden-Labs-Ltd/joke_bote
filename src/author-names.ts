import type Database from "better-sqlite3";

export function initAuthorNames(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS author_names (
      author_id INTEGER PRIMARY KEY REFERENCES authors(id), name TEXT NOT NULL
    );
    CREATE VIEW IF NOT EXISTS named_authors AS
      SELECT a.*, COALESCE(own.name, a.name) AS display_name,
        COALESCE(root.name, own.name, a.name) AS commit_name,
        COALESCE(root.name, own.name) AS notification_name
      FROM authors a
      LEFT JOIN author_names own ON own.author_id = a.id
      LEFT JOIN author_names root ON root.author_id = COALESCE(a.merged_into, a.id);
  `);
}

export function personKey(name: string, role: string) {
  return JSON.stringify([name, role]).normalize("NFC").toLowerCase();
}

export class NameError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

export function renameAuthor(db: Database.Database, id: number, expected: string, input: string) {
  const name = input.trim().replace(/\s+/g, " ");
  if (!Number.isSafeInteger(id) || id < 1 || !name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new NameError("Укажите имя длиной до 100 символов.");
  }
  db.transaction(() => {
    const row = db.prepare(`SELECT a.display_name, p.role, p.start_month, p.end_month
      FROM named_authors a LEFT JOIN payroll_people p ON p.author_id = a.id
      WHERE a.id = ? AND a.merged_into IS NULL`).get(id) as {
      display_name: string; role: string | null; start_month: string | null; end_month: string | null;
    } | undefined;
    if (!row || row.display_name !== expected) {
      throw new NameError("Профиль изменился. Обновите страницу и повторите действие.", 409);
    }
    if (row.role !== null) {
      const key = personKey(name, row.role);
      const duplicate = db.prepare(`SELECT 1 FROM payroll_people WHERE author_id != ? AND person_key = ?
        AND (end_month IS NULL OR end_month > ?) AND (? IS NULL OR start_month < ?)`)
        .get(id, key, row.start_month, row.end_month, row.end_month);
      if (duplicate) throw new NameError("Сотрудник с таким именем и ролью уже добавлен.", 409);
      db.prepare("UPDATE payroll_people SET person_key = ? WHERE author_id = ?").run(key, id);
    }
    db.prepare(`INSERT INTO author_names(author_id, name) VALUES (?, ?)
      ON CONFLICT(author_id) DO UPDATE SET name = excluded.name`).run(id, name);
  }).immediate();
}
