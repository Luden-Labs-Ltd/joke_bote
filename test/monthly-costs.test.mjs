import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { Costs } from "../dist/costs.js";
import { importMonthlyCosts } from "../scripts/monthly-costs.mjs";

const month = "2026-12";
const options = { currentMonth: "2027-01" };
const amounts = ["12.34", "0.01", "2.30", "0.00"];
const expected = { month, openai: 1234, gemini: null, geminiIls: 231 };

function open(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  return db;
}

function importHistory(db, fields) {
  new Costs(db).update(new URLSearchParams({ action: "api-history", month, ...fields }));
}

test("imports missing amounts and stores the three Gemini sources for an exact repeat", t => {
  const db = open(t);
  importHistory(db, { [`${month}:OpenAI API`]: amounts[0] });
  const initial = importMonthlyCosts(db, month, amounts, options);
  assert.deepEqual(initial.apiHistory.at(-1), expected);
  assert.deepEqual(importMonthlyCosts(db, month, amounts, options), initial);
  assert.deepEqual(db.prepare("SELECT * FROM cost_monthly_imports").all(), [{
    month, openai: 1234, gemini_first: 1, gemini_second: 230, gemini_third: 0,
  }]);
  assert.throws(() => importMonthlyCosts(db, month, ["12.34", "0.00", "2.30", "0.01"], options), /разбивка/);
  assert.deepEqual(new Costs(db).view(month), initial);
});

test("rejects invalid months and amounts before writing", t => {
  const db = open(t);
  for (const invalid of ["2026-11", "2027-01", "2026-1", "2026-13"]) {
    assert.throws(() => importMonthlyCosts(db, invalid, amounts, options), /закрытый месяц/);
  }
  for (const invalid of ["1", "1.2", "1.234", "-1.00", "1,00", 1, undefined]) {
    assert.throws(() => importMonthlyCosts(db, month, [invalid, ...amounts.slice(1)], options), /знаками/);
  }
  assert.throws(() => importMonthlyCosts(db, month, amounts.slice(1), options), /три суммы/);
  assert.equal(db.prepare("SELECT count(*) FROM sqlite_master").pluck().get(), 0);
});

test("rejects conflicting USD Gemini facts and does not insert OpenAI", t => {
  const db = open(t);
  importHistory(db, { [`${month}:Gemini API`]: "0.00" });
  assert.throws(() => importMonthlyCosts(db, month, amounts, options), /USD/);
  assert.deepEqual(new Costs(db).view(month).apiHistory.at(-1), { month, openai: null, gemini: 0 });
});

test("replaces December provisional figures only when both previous amounts match", t => {
  const db = open(t);
  importHistory(db, { [`${month}:OpenAI API`]: "5.00", [`${month}:Gemini ILS`]: "3.00" });
  const costs = new Costs(db);
  const original = costs.view(month);
  const provisional = { month, openai: 500, geminiIls: 300 };
  for (const candidate of [undefined, { ...provisional, geminiIls: 299 }, { ...provisional, month: "2026-11" }]) {
    assert.throws(() => importMonthlyCosts(db, month, amounts, { ...options, provisional: candidate }), /другие/);
    assert.deepEqual(costs.view(month), original);
  }

  const revised = importMonthlyCosts(db, month, amounts, { ...options, provisional });
  assert.deepEqual(revised.apiHistory.at(-1), expected);
  assert.deepEqual(revised.rows.map(row => ({ ...row, actual: null, actualIls: null })),
    original.rows.map(row => ({ ...row, actual: null, actualIls: null })));
  assert.throws(() => importMonthlyCosts(db, month, ["50.00", ...amounts.slice(1)], {
    ...options, provisional: { month, openai: 1234, geminiIls: 231 },
  }), /разбивка/);
});

test("rolls back earlier inserts if saving the Gemini total fails", t => {
  const db = open(t);
  const costs = new Costs(db);
  const initial = costs.view(month);
  db.exec(`CREATE TRIGGER fail_gemini BEFORE INSERT ON cost_gemini_ils
    BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
  assert.throws(() => importMonthlyCosts(db, month, amounts, options), /synthetic failure/);
  assert.deepEqual(costs.view(month), initial);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='cost_monthly_imports'").get(), undefined);
});
