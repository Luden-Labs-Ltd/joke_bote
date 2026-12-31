import { Costs, isOrganizationApi } from "../dist/costs.js";
import { currentMonth } from "../dist/month.js";

function parseAmount(amount) {
  if (typeof amount !== "string" || !/^\d{1,8}\.\d{2}$/.test(amount)) {
    throw new Error("Укажите четыре суммы с двумя знаками после точки.");
  }
  const [whole, fraction] = amount.split(".");
  return Number(whole) * 100 + Number(fraction);
}

const formatAmount = amount => (amount / 100).toFixed(2);

function saveActual(costs, month, row, actual) {
  const field = row.service === "OpenAI API" ? "actual" : "actualIls";
  costs.update(new URLSearchParams({
    action: "save",
    month,
    id: String(row.id),
    account: row.account,
    owner: row.owner,
    service: row.service,
    estimate: row.estimate === null ? "" : formatAmount(row.estimate),
    pending: String(row.pending),
    [field]: formatAmount(actual),
  }));
}

export function importMonthlyCosts(db, month, amounts, options = {}) {
  const current = options.currentMonth ?? currentMonth();
  if (typeof current !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(current)) {
    throw new Error("Проверьте текущий месяц.");
  }
  const previous = new Date(`${current}-01T00:00:00Z`);
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  if (month !== previous.toISOString().slice(0, 7) || month < "2020-01") {
    throw new Error("Импорт доступен только за предыдущий закрытый месяц.");
  }
  if (!Array.isArray(amounts) || amounts.length !== 4) {
    throw new Error("Укажите сумму OpenAI и три суммы Gemini.");
  }
  const [openai, geminiFirst, geminiSecond, geminiThird] = Array.from(amounts, parseAmount);
  const geminiIls = geminiFirst + geminiSecond + geminiThird;

  return db.transaction(() => {
    const costs = new Costs(db);
    const view = costs.view(month);
    const existing = view.apiHistory.at(-1);
    if (existing.gemini !== null) {
      throw new Error(`За ${month} уже внесён факт Gemini API в USD.`);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS cost_monthly_imports (
        month TEXT NOT NULL PRIMARY KEY,
        openai INTEGER NOT NULL,
        gemini_first INTEGER NOT NULL,
        gemini_second INTEGER NOT NULL,
        gemini_third INTEGER NOT NULL
      )
    `);
    const imported = db.prepare("SELECT * FROM cost_monthly_imports WHERE month=?").get(month);
    if (imported && (imported.openai !== openai || imported.gemini_first !== geminiFirst ||
        imported.gemini_second !== geminiSecond || imported.gemini_third !== geminiThird)) {
      throw new Error(`За ${month} уже импортирована другая разбивка расходов.`);
    }

    const amountsToSave = [
      { service: "OpenAI API", field: "OpenAI API", old: existing.openai, actual: openai },
      { service: "Gemini API", field: "Gemini ILS", old: existing.geminiIls ?? null, actual: geminiIls },
    ];
    const changes = amountsToSave.filter(({old, actual}) => old !== actual);
    const replaced = changes.filter(({old}) => old !== null);
    if (replaced.length) {
      const { provisional } = options;
      if (imported || month !== "2026-12" || provisional?.month !== month ||
          !Number.isSafeInteger(provisional.openai) || !Number.isSafeInteger(provisional.geminiIls) ||
          existing.openai !== provisional.openai || existing.geminiIls !== provisional.geminiIls) {
        throw new Error(`За ${month} уже внесены другие фактические расходы.`);
      }
      for (const {service, actual} of replaced) {
        const row = view.rows.find(row => isOrganizationApi(row) && row.service === service);
        saveActual(costs, month, row, actual);
      }
    }

    const history = new URLSearchParams({ action: "api-history", month });
    for (const {field, old, actual} of changes) {
      if (old === null) history.set(`${month}:${field}`, formatAmount(actual));
    }
    if (history.size > 2) costs.update(history);

    if (!imported) {
      db.prepare("INSERT INTO cost_monthly_imports VALUES(?,?,?,?,?)")
        .run(month, openai, geminiFirst, geminiSecond, geminiThird);
    }
    return costs.view(month);
  }).immediate();
}
