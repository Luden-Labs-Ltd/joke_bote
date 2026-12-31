const timeZone = "America/Los_Angeles";
const monthFormat = new Intl.DateTimeFormat("en-US", {
  timeZone,
  year: "numeric",
  month: "2-digit",
});

function billingSources(sources) {
  if (!Array.isArray(sources) || sources.length !== 3) throw Error("Expected three Gemini billing sources");

  const accounts = new Set();
  return Array.from(sources, source => {
    const { project, dataset, account, location } = source ?? {};
    if (typeof project !== "string" || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
        typeof dataset !== "string" || !/^[a-zA-Z0-9_]{1,1024}$/.test(dataset) ||
        typeof account !== "string" || !/^[a-z0-9]{6}(?:-[a-z0-9]{6}){2}$/i.test(account) ||
        location !== "EU") throw Error("Invalid Gemini billing source");

    const accountId = account.toUpperCase();
    if (accounts.has(accountId)) throw Error("Duplicate Gemini billing account");
    accounts.add(accountId);
    return { project, dataset, accountId, location };
  });
}

async function accountCosts({ project, dataset, accountId, location }, jobProject, start, token, request) {
  const table = `${project}.${dataset}.gcp_billing_export_v1_${accountId.replaceAll("-", "_")}`;
  const query = `
    SELECT billing_account_id, currency,
      IF(
        COUNTIF(cost IS NULL OR EXISTS (SELECT 1 FROM UNNEST(credits) AS credit WHERE credit.amount IS NULL)) = 0,
        CAST(ROUND(SUM(CAST(cost AS NUMERIC) + COALESCE((
          SELECT SUM(CAST(credit.amount AS NUMERIC)) FROM UNNEST(credits) AS credit
        ), NUMERIC '0')) * 100) AS INT64),
        NULL
      ) AS agorot
    FROM \`${table}\`
    WHERE service.description = 'Gemini API'
      AND usage_start_time >= TIMESTAMP(@month_start, '${timeZone}')
      AND usage_start_time < TIMESTAMP(DATE_ADD(@month_start, INTERVAL 1 MONTH), '${timeZone}')
    GROUP BY billing_account_id, currency`;
  const url = new URL(`https://bigquery.googleapis.com/bigquery/v2/projects/${jobProject}/queries`);

  let report;
  try {
    const response = await request(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        location,
        useLegacySql: false,
        maximumBytesBilled: "33554432",
        maxResults: 2,
        timeoutMs: 15000,
        parameterMode: "NAMED",
        queryParameters: [{
          name: "month_start",
          parameterType: { type: "DATE" },
          parameterValue: { value: start },
        }],
      }),
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw Error();
    report = await response.json();
  } catch {
    throw Error("Gemini billing query unavailable");
  }

  if (report?.jobComplete !== true || report.error ||
      (report.errors !== undefined && (!Array.isArray(report.errors) || report.errors.length !== 0)) ||
      report.pageToken || report.totalRows !== "1" || !Array.isArray(report.rows) || report.rows.length !== 1) {
    throw Error("Incomplete Gemini billing report");
  }

  const fields = report.rows[0]?.f;
  if (!Array.isArray(fields) || fields.length !== 3 || fields[0]?.v !== accountId || fields[1]?.v !== "ILS") {
    throw Error("Invalid Gemini billing account or currency");
  }

  const amount = fields[2]?.v;
  if (typeof amount !== "string" || !/^-?\d+$/.test(amount) || !Number.isSafeInteger(Number(amount))) {
    throw Error("Invalid Gemini billing amount");
  }
  return BigInt(amount);
}

export function geminiBillingMonth(now) {
  const parts = monthFormat.formatToParts(now);
  return `${parts.find(part => part.type === "year").value}-${parts.find(part => part.type === "month").value}`;
}

export async function geminiCosts({ sources, jobProject, token, month, request = fetch, now = new Date() } = {}) {
  if (typeof token !== "string" || !/^\S+$/.test(token)) throw Error("Missing Gemini billing credential");
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw Error("Invalid Gemini billing date");
  const currentMonth = geminiBillingMonth(now);
  if (month === undefined) month = currentMonth;
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > currentMonth) {
    throw Error("Invalid Gemini billing month");
  }

  const configuredSources = billingSources(sources);
  if (jobProject !== undefined && !configuredSources.some(s => s.project === jobProject)) throw Error("Unknown job project");
  const amounts = await Promise.all(configuredSources.map(source => accountCosts(source, jobProject ?? source.project, `${month}-01`, token, request)));
  const current = Number(amounts.reduce((total, amount) => total + amount, 0n));
  if (!Number.isSafeInteger(current)) throw Error("Invalid Gemini billing total");
  return { month, current, accounts: amounts.map(Number) };
}
