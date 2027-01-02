import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { gross, Payroll, PayrollConflictError, PayrollNotFoundError, PayrollValidationError } from "../dist/payroll.js";

const january = "2025-01";
const february = "2025-02";
const march = "2025-03";

function createAuthors(db) {
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE authors (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0, merged_into INTEGER REFERENCES authors(id)
    );
    CREATE TABLE product_commits(author_id INTEGER, committed_at TEXT);
    INSERT INTO authors(id, name) VALUES (1, 'Alice'), (2, 'Bob'), (3, 'Charlie'), (4, 'Dana');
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
