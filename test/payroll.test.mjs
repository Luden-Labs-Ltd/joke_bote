import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { batchRevision, gross, Payroll, PayrollConflictError, PayrollNotFoundError, PayrollValidationError } from "../dist/payroll.js";

const january = "2025-01";
const february = "2025-02";
const march = "2025-03";
const april = "2025-04";

function createAuthors(db) {
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE authors (
      id INTEGER PRIMARY KEY, identity_key TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0, merged_into INTEGER REFERENCES authors(id)
    );
    CREATE TABLE product_commits(author_id INTEGER, committed_at TEXT);
    INSERT INTO authors(id, identity_key, name) VALUES
      (1, 'github:alice', 'Alice'), (2, 'github:bob', 'Bob'),
      (3, 'github:charlie', 'Charlie'), (4, 'github:dana', 'Dana');
    INSERT INTO product_commits SELECT id, month || '-15T12:00:00Z' FROM authors CROSS JOIN
      (SELECT '2024-12' month UNION ALL SELECT '2025-01' UNION ALL SELECT '2025-02' UNION ALL SELECT '2025-03');
  `);
}

function open(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  createAuthors(db);
  return { db, payroll: new Payroll(db) };
}

function row(payroll, month, id = 1) {
  return payroll.list(month).find(row => row.id === id);
}

function form(payroll, month, fields = {}, id = 1) {
  return new URLSearchParams({ action: "save", mode: "hourly", rate: "12,35", hours: "1.50",
    revision: row(payroll, month, id).revision, ...fields });
}

function amounts({ mode, rate, hours, net }) {
  return { mode, rate, hours, net };
}

test("rounds hourly payouts and gross in cents, and persists fractional values", t => {
  const { payroll } = open(t);
  assert.deepEqual(amounts(row(payroll, january)), { mode: "hourly", rate: 0, hours: 0, net: 0 });
  payroll.save(january, 1, form(payroll, january));
  const saved = row(payroll, january);
  assert.deepEqual(amounts(saved), { mode: "hourly", rate: 1235, hours: 150, net: 1853 });
  assert.equal(gross(saved.net), 2059);
  assert.equal(gross(0), 0);
});

test("carries only the most recent prior mode and rate and preserves saved months", t => {
  const { payroll } = open(t);
  payroll.save(january, 1, form(payroll, january, { mode: "fixed", rate: "1000,99" }));
  assert.deepEqual(amounts(row(payroll, february)), { mode: "fixed", rate: 100099, hours: 0, net: 0 });
  assert.equal(row(payroll, "2024-12").rate, 0);
  payroll.save(february, 1, form(payroll, february));
  const savedFebruary = row(payroll, february);
  assert.deepEqual(amounts(row(payroll, march)), { mode: "hourly", rate: 1235, hours: 0, net: 0 });
  payroll.save(january, 1, form(payroll, january, { mode: "fixed", rate: "2000.00" }));
  assert.deepEqual(row(payroll, february), savedFebruary);
  payroll.save(february, 1, form(payroll, february, { action: "clear" }));
  assert.deepEqual(amounts(row(payroll, february)), { mode: "fixed", rate: 200000, hours: 0, net: 0 });
  assert.deepEqual(amounts(row(payroll, march)), { mode: "fixed", rate: 200000, hours: 0, net: 0 });
});

test("retains paid hidden and merged authors under their original IDs until cleared", t => {
  const { db, payroll } = open(t);
  payroll.save(january, 2, form(payroll, january, {}, 2));
  payroll.save(january, 3, form(payroll, january, { mode: "fixed", rate: "1500" }, 3));
  db.exec(`UPDATE authors SET hidden = 1 WHERE id IN (2, 4);
    UPDATE authors SET hidden = 1, merged_into = 1 WHERE id = 3;`);
  assert.deepEqual(payroll.list(january).map(({ id, archived, net }) => [id, archived, net]), [
    [1, false, 0], [2, true, 1853], [3, true, 150000],
  ]);
  assert.deepEqual(payroll.list(february).map(({ id }) => id), [1]);
  assert.throws(() => payroll.save(january, 3, form(payroll, january, {}, 3)), PayrollConflictError);
  assert.throws(() => payroll.save(february, 3, form(payroll, february)), PayrollNotFoundError);
  payroll.save(january, 3, form(payroll, january, { action: "clear" }, 3));
  assert.deepEqual(payroll.list(january).map(({ id }) => id), [1, 2]);
});

test("rejects stale saves, clears and carried values across SQLite connections and restarts", t => {
  const dir = mkdtempSync(join(tmpdir(), "manager-payroll-"));
  const path = join(dir, "commits.sqlite");
  const db = new Database(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  createAuthors(db);
  const payroll = new Payroll(db);
  const initialForm = form(payroll, january);
  const otherDb = new Database(path);
  try {
    const other = new Payroll(otherDb);
    other.save(january, 1, initialForm);
    assert.throws(() => payroll.save(january, 1, initialForm), PayrollConflictError);
    const savedForm = form(payroll, january, { action: "clear" });
    const carriedForm = form(payroll, february);
    other.save(january, 1, form(other, january, { rate: "15.00" }));
    assert.throws(() => payroll.save(january, 1, savedForm), PayrollConflictError);
    assert.throws(() => payroll.save(february, 1, carriedForm), PayrollConflictError);
    other.save(january, 1, form(other, january, { action: "clear" }));
  } finally {
    otherDb.close();
  }
  const reopened = new Database(path);
  try {
    const current = new Payroll(reopened);
    assert.equal(row(current, january).net, 0);
    assert.throws(() => current.save(january, 1, initialForm), PayrollConflictError);
  } finally {
    reopened.close();
  }
});

test("validates months, modes, decimal precision, positive net and actual month hours", t => {
  const { payroll } = open(t);
  for (const month of ["2025-2", "2025-13", "2019-12", "9999-01"]) {
    assert.throws(() => payroll.list(month), PayrollValidationError);
    assert.throws(() => payroll.save(month, 1, form(payroll, february)), PayrollValidationError);
  }
  for (const fields of [
    { mode: "other" }, { action: "update" }, { revision: "" }, { rate: "1e3" }, { rate: "-1" },
    { rate: "0.001" }, { rate: "0,01", hours: "0,01" }, { hours: "" }, { hours: "672.01" },
    { rate: "100000.01" }, { mode: "fixed", rate: "100000000.01" }, { mode: "fixed", rate: "0" },
  ]) {
    assert.throws(() => payroll.save(february, 1, form(payroll, february, fields)), PayrollValidationError);
    assert.equal(row(payroll, february).net, 0);
  }
  payroll.save(february, 1, form(payroll, february, { rate: ",50", hours: "672" }));
  assert.deepEqual(amounts(row(payroll, february)), { mode: "hourly", rate: 50, hours: 67200, net: 33600 });
});

test("activity uses Minsk month boundaries and includes merged profiles only through their root", t => {
  const { db, payroll } = open(t);
  const stale = form(payroll, january);
  db.exec(`DELETE FROM product_commits;
    UPDATE authors SET merged_into = 2, hidden = 1 WHERE id = 3;
    INSERT INTO product_commits VALUES (1, '2024-12-31T20:59:59Z'), (3, '2024-12-31T21:00:00Z'),
      (3, '2025-01-05T12:00:00Z'), (4, '2025-01-31T21:00:00Z');`);
  assert.deepEqual(payroll.list(january).map(r => r.id), [2]);
  assert.deepEqual(payroll.list(february).map(r => r.id), [4]);
  assert.throws(() => payroll.save(january, 1, stale), PayrollNotFoundError);
  payroll.save(january, 2, form(payroll, january, {}, 2));
  db.exec("DELETE FROM product_commits");
  assert.equal(row(payroll, january, 2).archived, true);
});

test("includes manual employees without commits from the selected month and carries their hourly rate", t => {
  const { db, payroll } = open(t);
  const id = payroll.addPerson(february, "София", "Дизайнер");
  const added = row(payroll, february, id);
  assert.equal(row(payroll, january, id), undefined);
  assert.equal(added.name, "София");
  assert.equal(added.role, "Дизайнер");
  assert.equal(added.archived, false);
  assert.equal(row(payroll, february).role, null);
  assert.equal(db.prepare("SELECT count(*) FROM product_commits WHERE author_id = ?").pluck().get(id), 0);

  payroll.save(february, id, form(payroll, february, { rate: "42,50", hours: "12,25" }, id));
  assert.deepEqual(amounts(row(payroll, february, id)), { mode: "hourly", rate: 4250, hours: 1225, net: 52063 });
  assert.deepEqual(amounts(row(payroll, march, id)), { mode: "hourly", rate: 4250, hours: 0, net: 0 });
});

test("requires a manual employee name, allows an empty role and rejects case-insensitive duplicates", t => {
  const { payroll } = open(t);
  assert.throws(() => payroll.addPerson(february, "  ", "Дизайнер"), PayrollValidationError);
  const id = payroll.addPerson(february, "София", "Дизайнер");
  assert.throws(() => payroll.addPerson(february, "СОФИЯ", "дизайнер"), PayrollConflictError);
  const noRole = payroll.addPerson(february, "София", "");
  assert.notEqual(noRole, id);
  assert.equal(row(payroll, february, noRole).role, "");
});

test("archives manual employees from the selected month while preserving saved payouts", t => {
  const { payroll } = open(t);
  const id = payroll.addPerson(january, "София", "Дизайнер");
  payroll.save(january, id, form(payroll, january, {}, id));
  const staleArchive = new URLSearchParams({ action: "archive", revision: row(payroll, february, id).revision });
  payroll.save(february, id, form(payroll, february, {}, id));
  assert.throws(() => payroll.save(february, id, staleArchive), PayrollConflictError);
  payroll.save(march, id, form(payroll, march, { hours: "2" }, id));
  const previous = row(payroll, january, id);
  const februaryAmounts = amounts(row(payroll, february, id));
  const marchAmounts = amounts(row(payroll, march, id));
  const stale = form(payroll, february, {}, id);
  assert.equal(row(payroll, april, id).archived, false);

  const archive = new URLSearchParams({ action: "archive", revision: stale.get("revision") });
  payroll.save(february, id, archive);
  assert.deepEqual(row(payroll, january, id), previous);
  assert.equal(row(payroll, february, id).archived, true);
  assert.equal(row(payroll, february, id).role, "Дизайнер");
  assert.deepEqual(amounts(row(payroll, february, id)), februaryAmounts);
  assert.equal(row(payroll, march, id).archived, true);
  assert.deepEqual(amounts(row(payroll, march, id)), marchAmounts);
  assert.equal(row(payroll, april, id), undefined);
  assert.throws(() => payroll.save(february, id, stale), PayrollConflictError);
});

test("rejects archiving a GitHub author through payroll", t => {
  const { payroll } = open(t);
  const author = row(payroll, february);
  const archive = new URLSearchParams({ action: "archive", revision: author.revision });
  assert.throws(() => payroll.save(february, author.id, archive), PayrollValidationError);
  assert.deepEqual(row(payroll, february), author);
});

test("batch uses monthly weekdays and fixed rates, keeps overrides and skips cleared or inactive people", t => {
  const { db, payroll } = open(t);
  const designer = payroll.addPerson(january, "Test Designer", "Design");
  for (const id of [1, 2, 3, designer]) {
    payroll.save(january, id, form(payroll, january, { rate: "8", hours: "125" }, id));
  }
  payroll.save(january, designer, form(payroll, january, { mode: "fixed", rate: "1400" }, designer));
  payroll.save(february, 2, form(payroll, february, { hours: "80" }, 2));
  const saved = row(payroll, february, 2);
  db.exec("UPDATE authors SET hidden=1 WHERE id=3");
  const batch = () => new URLSearchParams({ batchRevision: batchRevision(payroll.list(february)) });
  const request = batch();
  assert.equal(payroll.calculateAll(february, request), 2);
  assert.deepEqual(amounts(row(payroll, february)), { mode: "hourly", rate: 800, hours: 16000, net: 128000 });
  assert.deepEqual(amounts(row(payroll, february, designer)), { mode: "fixed", rate: 140000, hours: 0, net: 140000 });
  assert.deepEqual(row(payroll, february, 2), saved);
  assert.equal(row(payroll, february, 4).net, 0);
  assert.throws(() => payroll.calculateAll(february, request), PayrollConflictError);
  payroll.save(february, 1, form(payroll, february, { action: "clear" }));
  assert.equal(payroll.calculateAll(february, batch()), 0);
  assert.equal(row(payroll, february, 1).net, 0);
  assert.equal(row(payroll, january, 1).hours, 12500);
});

test("batch saves edits together or rolls back the whole month", t => {
  const { payroll } = open(t);
  const batch = new URLSearchParams({ batchRevision: batchRevision(payroll.list(february)),
    "edit-1": "mode=hourly&rate=8&hours=90.5", "edit-2": "mode=fixed&rate=-1" });
  assert.throws(() => payroll.calculateAll(february, batch), PayrollValidationError);
  assert.equal(row(payroll, february).net, 0);
  batch.set("edit-2", "mode=fixed&rate=500");
  assert.equal(payroll.calculateAll(february, batch), 2);
  assert.equal(row(payroll, february).net, 72400);
  assert.equal(row(payroll, february, 2).net, 50000);
  assert.throws(() => payroll.calculateAll("invalid", batch), PayrollValidationError);
});
