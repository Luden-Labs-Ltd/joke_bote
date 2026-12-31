import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { Costs } from "../dist/costs.js";
import { geminiCosts } from "../scripts/gemini-costs.mjs";
import { renderLive } from "../scripts/live-costs.mjs";
import { openaiCosts } from "../scripts/openai-costs.mjs";
import { startCosts } from "../scripts/server-costs.mjs";

const minute = 60_000;
const day = 24 * 60 * minute;
const previous = "2026-12";
const settle = () => new Promise(setImmediate);
const openai = month => ({ month, current: 1234 });
const gemini = month => ({ month, current: 606, accounts: [101, 202, 303] });
const railway = { start: "2026-12-17", end: "2027-01-17", current: 203, estimate: 787 };

function clock(t, now) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date(now) });
}

async function advance(t, ms) {
  t.mock.timers.tick(ms);
  await settle();
}

function database(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  return db;
}

test("polls per provider and keeps the last good data and retry times across restarts", async t => {
  const db = database(t);
  const events = [];
  let failOpenAI = false;
  const collectors = {
    openai: async month => {
      events.push(["openai", month]);
      if (failOpenAI) throw Error("secret error");
      return openai(month);
    },
    gemini: async month => {
      events.push(["gemini", month]);
      return gemini(month);
    },
    railway: async (...args) => {
      events.push(["railway", ...args]);
      return railway;
    },
  };
  clock(t, "2027-01-01T07:30:00Z");
  let getSnapshot = startCosts({ db, collectors });
  await settle();
  assert.deepEqual(events, [["openai", "2027-01"], ["gemini", "2026-12"], ["railway"]]);
  const initial = getSnapshot();
  assert.deepEqual(initial.gemini.data, gemini("2026-12"));

  failOpenAI = true;
  clock(t, "2027-01-01T07:40:00Z");
  getSnapshot = startCosts({ db, collectors });
  await settle();
  assert.deepEqual(getSnapshot(), initial);
  assert.equal(events.length, 3);
  await advance(t, 4 * minute);
  assert.equal(events.length, 3);
  await advance(t, minute);
  assert.deepEqual(events.slice(3), [["openai", "2027-01"], ["railway"]]);
  assert.deepEqual(getSnapshot().openai, { ...initial.openai, error: true });
  assert.match(renderLive(getSnapshot(), Date.now()), /Обновление задерживается/);
  assert.doesNotMatch(JSON.stringify(getSnapshot()), /secret/);

  clock(t, "2027-01-01T08:29:00Z");
  getSnapshot = startCosts({ db, collectors });
  await settle();
  assert.equal(events.filter(([provider]) => provider === "gemini").length, 1);
  failOpenAI = false;
  await advance(t, minute);
  assert.deepEqual(events.at(-1), ["gemini", "2027-01"]);
  assert.equal(getSnapshot().gemini.data.month, "2027-01");
  await advance(t, 14 * minute);
  assert.equal(getSnapshot().openai.error, undefined);
});

test("claims a refresh before awaiting the collector and rejects invalid replacements", async t => {
  const db = database(t);
  clock(t, "2027-01-01T09:00:00Z");
  let complete;
  let calls = 0;
  const collectors = {
    openai: month => {
      calls++;
      if (calls === 1) return new Promise(resolve => { complete = () => resolve(openai(month)); });
      return Promise.resolve(openai(previous));
    },
  };
  const first = startCosts({ db, collectors });
  const second = startCosts({ db, collectors });
  assert.equal(calls, 1);
  assert.deepEqual(second(), {});
  complete();
  await settle();
  const good = first().openai;
  assert.deepEqual(second(), first());
  await advance(t, 15 * minute);
  assert.equal(calls, 2);
  assert.deepEqual(second().openai, { ...good, error: true });
});

test("closes the month from 10:00 UTC+7 on the 3rd and retries incomplete data once a day", async t => {
  const db = database(t);
  const closedCalls = [];
  let ready = false;
  const costs = new Costs(db);
  costs.update(new URLSearchParams({
    action: "api-history", month: previous, [`${previous}:OpenAI API`]: "5.00", [`${previous}:Gemini ILS`]: "3.00",
  }));
  const collectors = {
    openai: async month => {
      if (month === previous) closedCalls.push("openai");
      return openai(month);
    },
    gemini: async month => {
      if (month === previous) {
        closedCalls.push("gemini");
        if (!ready) return { month, current: 606, accounts: [101, 505] };
      }
      return gemini(month);
    },
  };
  const provisional = { month: previous, openai: 500, geminiIls: 300 };
  clock(t, "2027-01-03T02:59:00Z");
  startCosts({ db, collectors, provisional, firstMonth: previous });
  await settle();
  assert.deepEqual(closedCalls, []);
  await advance(t, minute);
  assert.deepEqual(closedCalls, ["openai", "gemini"]);
  assert.equal(costs.view(previous).apiHistory.at(-1).openai, 500);

  clock(t, "2027-01-04T02:59:00Z");
  startCosts({ db, collectors, provisional, firstMonth: previous });
  await settle();
  assert.deepEqual(closedCalls, ["openai", "gemini"]);
  ready = true;
  await advance(t, minute);
  assert.deepEqual(closedCalls, ["openai", "gemini", "openai", "gemini"]);
  assert.deepEqual(costs.view(previous).apiHistory.at(-1), {
    month: previous, openai: 1234, gemini: null, geminiIls: 606,
  });
  assert.deepEqual(db.prepare("SELECT * FROM cost_monthly_imports").get(), {
    month: previous, openai: 1234, gemini_first: 101, gemini_second: 202, gemini_third: 303,
  });
  await advance(t, day);
  assert.equal(closedCalls.length, 4);
});

test("skips closing months before the first configured month", async t => {
  const db = database(t);
  const openaiMonths = [];
  const collectors = {
    openai: async month => {
      openaiMonths.push(month);
      return openai(month);
    },
    gemini,
  };
  const firstMonth = "2027-01";
  clock(t, "2027-01-03T03:00:00Z");
  startCosts({ db, collectors, firstMonth });
  await settle();
  assert.deepEqual(openaiMonths, ["2027-01"]);
  assert.deepEqual(db.prepare("SELECT month FROM cost_monthly_schedule").all(), []);

  clock(t, "2027-02-03T03:00:00Z");
  startCosts({ db, collectors, firstMonth });
  await settle();
  assert.deepEqual(openaiMonths, ["2027-01", "2027-02", "2027-01"]);
  assert.deepEqual(db.prepare("SELECT month FROM cost_monthly_imports").get(), { month: firstMonth });
});

test("preserves manual actuals when closed totals conflict", async t => {
  const db = database(t);
  const costs = new Costs(db);
  costs.update(new URLSearchParams({
    action: "api-history", month: previous, [`${previous}:OpenAI API`]: "8.00", [`${previous}:Gemini ILS`]: "3.00",
  }));
  clock(t, "2027-01-03T22:00:00Z");
  startCosts({
    db,
    collectors: { openai, gemini },
    provisional: { month: previous, openai: 500, geminiIls: 300 },
  });
  await settle();
  assert.deepEqual(costs.view(previous).apiHistory.at(-1), {
    month: previous, openai: 800, gemini: null, geminiIls: 300,
  });
  assert.equal(db.prepare("SELECT complete FROM cost_monthly_schedule").pluck().get(), 0);
});

test("requires coverage of each UTC day in a closed OpenAI month", async () => {
  const month = "2028-02";
  const now = new Date("2028-03-03T12:00:00Z");
  const start = Date.parse(`${month}-01T00:00:00Z`) / 1000;
  const secondsPerDay = day / 1000;
  const buckets = Array.from({ length: 29 }, (_, index) => ({
    start_time: start + index * secondsPerDay,
    end_time: start + (index + 1) * secondsPerDay,
    results: index === 0 || index === 28 ? [{ amount: { currency: "usd", value: 1.004 } }] : [],
  }));
  const options = { key: "sk-admin-fixture", month, now };
  const request = async url => {
    assert.equal(url.searchParams.get("start_time"), String(start));
    assert.equal(url.searchParams.get("end_time"), String(start + 29 * secondsPerDay));
    return url.searchParams.has("page")
      ? Response.json({ data: buckets.slice(15), has_more: false })
      : Response.json({ data: buckets.slice(0, 15), has_more: true, next_page: "next" });
  };
  assert.deepEqual(await openaiCosts({ ...options, request }), { month, current: 201 });
  await assert.rejects(openaiCosts({
    ...options, request: async () => Response.json({ data: buckets.filter((_, index) => index !== 14) }),
  }), /Incomplete OpenAI report/);
  await assert.rejects(openaiCosts({
    ...options, request: async () => Response.json({ data: [...buckets.slice(0, -1), { ...buckets.at(-1), end_time: start }] }),
  }), /Invalid cost bucket/);
  await assert.rejects(openaiCosts({ ...options, month: "2028-04", request }), /billing month/);
});

test("requests the chosen closed Gemini usage month and requires all three exports", async () => {
  const projects = ["alpha-fixture", "beta-fixture", "gamma-fixture"];
  const sources = projects.map((project, index) => ({
    project, dataset: "billing", location: "EU", account: `00000${index}-A00000-B00000`,
  }));
  let incomplete = false;
  const request = async (url, options) => {
    const source = sources.find(({ project }) => url.pathname.endsWith(`/${project}/queries`));
    assert.equal(JSON.parse(options.body).queryParameters[0].parameterValue.value, "2026-12-01");
    if (incomplete && source === sources[2]) return Response.json({ jobComplete: false });
    const f = [source.account, "ILS", "101"].map(v => ({ v }));
    return Response.json({ jobComplete: true, totalRows: "1", rows: [{ f }] });
  };
  const options = { sources, token: "fixture", request, now: new Date("2027-01-03T12:00:00Z"), month: previous };
  assert.deepEqual(await geminiCosts(options), { month: previous, current: 303, accounts: [101, 101, 101] });
  incomplete = true;
  await assert.rejects(geminiCosts(options), /Incomplete Gemini billing report/);
  await assert.rejects(geminiCosts({ ...options, month: "2027-02" }), /billing month/);
});
