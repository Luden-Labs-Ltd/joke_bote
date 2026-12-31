import { geminiBillingMonth } from "./gemini-costs.mjs";
import { importMonthlyCosts } from "./monthly-costs.mjs";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const pollIntervals = { openai: 15 * minute, gemini: hour, railway: 15 * minute };

function apiData(name, month, data) {
  if (data?.month !== month || !Number.isSafeInteger(data.current)) {
    throw Error("Invalid API costs");
  }
  if (name === "openai") return { month, current: data.current };
  const accounts = Array.from(Array.isArray(data.accounts) ? data.accounts : []);
  if (accounts.length !== 3 || !accounts.every(Number.isSafeInteger) ||
      accounts.reduce((total, amount) => total + BigInt(amount), 0n) !== BigInt(data.current)) {
    throw Error("Incomplete Gemini costs");
  }
  return { month, current: data.current, accounts };
}

function railwayData(data) {
  const { start, end, current, estimate, usage } = data ?? {};
  if (typeof start !== "string" || typeof end !== "string" || !(Date.parse(start) < Date.parse(end)) ||
      ![current, estimate].every(amount => Number.isSafeInteger(amount) && amount >= 0)) {
    throw Error("Invalid Railway costs");
  }
  return { start, end, current, estimate, ...(Number.isSafeInteger(usage) && usage >= 0 ? { usage } : {}) };
}

export function startCosts({ db, collectors, provisional, firstMonth = "2020-01" }) {
  if (typeof firstMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(firstMonth) || firstMonth < "2020-01") {
    throw Error("Invalid first cost month");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_live_snapshot (
      provider TEXT PRIMARY KEY,
      attempted_at INTEGER NOT NULL,
      at TEXT,
      data TEXT,
      error INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS cost_monthly_schedule (
      month TEXT PRIMARY KEY,
      attempted_at INTEGER NOT NULL,
      complete INTEGER NOT NULL DEFAULT 0
    );
  `);
  const snapshot = db.prepare("SELECT provider, at, data, error FROM cost_live_snapshot WHERE data IS NOT NULL OR error = 1");
  const claimLive = db.prepare(`
    INSERT INTO cost_live_snapshot (provider, attempted_at) VALUES (?, ?)
    ON CONFLICT(provider) DO UPDATE SET attempted_at = excluded.attempted_at
    WHERE cost_live_snapshot.attempted_at <= ?
  `);
  const saveLive = db.prepare(`
    UPDATE cost_live_snapshot SET at = ?, data = ?, error = 0 WHERE provider = ? AND attempted_at = ?
  `);
  const failLive = db.prepare("UPDATE cost_live_snapshot SET error = 1 WHERE provider = ? AND attempted_at = ?");
  const claimMonth = db.prepare(`
    INSERT INTO cost_monthly_schedule (month, attempted_at) VALUES (?, ?)
    ON CONFLICT(month) DO UPDATE SET attempted_at = excluded.attempted_at
    WHERE cost_monthly_schedule.complete = 0 AND cost_monthly_schedule.attempted_at <= ?
  `);
  const getMonth = db.prepare("SELECT attempted_at FROM cost_monthly_schedule WHERE month = ?");
  const finishMonth = db.prepare("UPDATE cost_monthly_schedule SET complete = 1 WHERE month = ?");
  const importTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cost_monthly_imports'");
  const beginMonth = db.transaction((month, now) => {
    if (importTable.get() && db.prepare("SELECT 1 FROM cost_monthly_imports WHERE month = ?").get(month)) {
      return false;
    }
    return Boolean(claimMonth.run(month, now, now - day).changes);
  });
  const saveMonth = db.transaction((month, currentMonth, now, amounts) => {
    if (getMonth.get(month)?.attempted_at !== now) return;
    importMonthlyCosts(db, month, amounts, { currentMonth, provisional });
    finishMonth.run(month);
  });

  async function poll(provider, month, now) {
    if (!claimLive.run(provider, now, now - pollIntervals[provider]).changes) return;
    let data;
    try {
      const collect = collectors[provider];
      data = provider === "railway" ? railwayData(await collect()) : apiData(provider, month, await collect(month));
    } catch {
      if (db.open) failLive.run(provider, now);
      return;
    }
    if (db.open) saveLive.run(new Date().toISOString(), JSON.stringify(data), provider, now);
  }

  async function collectApi(provider, month) {
    return apiData(provider, month, await collectors[provider](month));
  }

  async function closeMonth(month, currentMonth, now) {
    if (!beginMonth.immediate(month, now)) return;
    try {
      const [openai, gemini] = await Promise.all([collectApi("openai", month), collectApi("gemini", month)]);
      const amounts = [openai.current, ...gemini.accounts].map(amount => (amount / 100).toFixed(2));
      if (db.open) saveMonth.immediate(month, currentMonth, now, amounts);
    } catch {
      // Leave the attempt in SQLite for the next daily retry.
    }
  }

  function tick() {
    if (!db.open) return;
    const now = Date.now();
    const utc = new Date(now);
    const reportingDate = new Date(now + 7 * hour);
    const jobs = [];
    if (collectors.openai) jobs.push(poll("openai", utc.toISOString().slice(0, 7), now));
    if (collectors.gemini) jobs.push(poll("gemini", geminiBillingMonth(utc), now));
    if (collectors.railway) jobs.push(poll("railway", undefined, now));
    const closeTime = reportingDate.getUTCDate() > 3 ||
      (reportingDate.getUTCDate() === 3 && reportingDate.getUTCHours() >= 10);
    if (collectors.openai && collectors.gemini && closeTime) {
      const currentMonth = reportingDate.toISOString().slice(0, 7);
      reportingDate.setUTCDate(0);
      const month = reportingDate.toISOString().slice(0, 7);
      if (month >= firstMonth) jobs.push(closeMonth(month, currentMonth, now));
    }
    for (const job of jobs) {
      job.catch(() => console.error("Could not update server cost schedule"));
    }
  }

  setInterval(tick, minute).unref();
  tick();
  return () => Object.fromEntries(snapshot.all().map(({ provider, at, data, error }) => [
    provider, { ...(data === null ? {} : { at, data: JSON.parse(data) }), ...(error ? { error: true } : {}) },
  ]));
}
