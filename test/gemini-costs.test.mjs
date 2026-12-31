import assert from "node:assert/strict";
import test from "node:test";
import { geminiCosts } from "../scripts/gemini-costs.mjs";

const sources = [
  { project: "alpha-mock", dataset: "billing_export", account: "000001-A00101-B00101", location: "EU" },
  { project: "beta-mock", dataset: "billing_export", account: "000002-A00202-B00202", location: "EU" },
  { project: "gamma-mock", dataset: "billing_export", account: "000003-A00303-B00303", location: "EU" },
];
const token = "fixture-token";
const now = new Date("2027-01-01T05:00:00Z");

function report(account, agorot = "101", currency = "ILS") {
  return { jobComplete: true, totalRows: "1", rows: [{ f: [{ v: account }, { v: currency }, { v: agorot }] }] };
}

function sourceForUrl(url) {
  return sources.find(source => url.pathname === `/bigquery/v2/projects/${source.project}/queries`);
}

test("queries each EU standard billing export for the Los Angeles usage month", async () => {
  const calls = [];
  const amounts = ["101", "-12", "0"];
  const request = async (url, options) => {
    calls.push({ url, options });
    const source = sourceForUrl(url);
    return Response.json(report(source?.account, amounts[sources.indexOf(source)]));
  };

  assert.deepEqual(await geminiCosts({ sources, token, now, request }), {
    month: "2026-12", current: 89, accounts: [101, -12, 0],
  });
  assert.equal(calls.length, 3);
  for (const [index, { url, options }] of calls.entries()) {
    const source = sources[index];
    assert.equal(url.origin, "https://bigquery.googleapis.com");
    assert.equal(sourceForUrl(url), source);
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, "error");
    const body = JSON.parse(options.body);
    assert.equal(body.location, "EU");
    assert.equal(body.maximumBytesBilled, "33554432");
    assert.equal(body.useLegacySql, false);
    assert.match(body.query, new RegExp(`\`${source.project}\\.${source.dataset}\\.gcp_billing_export_v1_${source.account.replaceAll("-", "_")}\``));
    assert.match(body.query, /service\.description = 'Gemini API'/);
    assert.match(body.query, /usage_start_time >= TIMESTAMP\(@month_start, 'America\/Los_Angeles'\)/);
    assert.match(body.query, /usage_start_time < TIMESTAMP\(DATE_ADD\(@month_start, INTERVAL 1 MONTH\), 'America\/Los_Angeles'\)/);
    assert.match(body.query, /SUM\(CAST\(cost AS NUMERIC\) \+ COALESCE/);
    assert.match(body.query, /SUM\(CAST\(credit\.amount AS NUMERIC\)\) FROM UNNEST\(credits\)/);
    assert.deepEqual(body.queryParameters, [{
      name: "month_start", parameterType: { type: "DATE" }, parameterValue: { value: "2026-12-01" },
    }]);
  }
});

test("switches months at Los Angeles midnight in daylight saving time", async () => {
  const request = async url => Response.json(report(sourceForUrl(url).account));
  const before = await geminiCosts({ sources, token, now: new Date("2027-07-01T06:59:59Z"), request });
  const after = await geminiCosts({ sources, token, now: new Date("2027-07-01T07:00:00Z"), request });
  assert.equal(before.month, "2027-06");
  assert.equal(after.month, "2027-07");
});

test("validates all configuration before making any requests", async () => {
  let calls = 0;
  const request = async () => { calls++; };
  const cases = [
    [{ sources: sources.slice(0, 2) }, /three Gemini/],
    [{ sources: [...sources.slice(0, 2), { ...sources[2], account: sources[0].account.toLowerCase() }] }, /Duplicate/],
    [{ sources: [...sources.slice(0, 2), { ...sources[2], dataset: "billing`" }] }, /Invalid Gemini billing source/],
    [{ sources: [...sources.slice(0, 2), { ...sources[2], location: "US" }] }, /Invalid Gemini billing source/],
    [{ token: "invalid token" }, /credential/],
    [{ now: new Date(NaN) }, /billing date/],
  ];
  for (const [overrides, error] of cases) {
    await assert.rejects(geminiCosts({ sources, token, now, request, ...overrides }), error);
  }
  assert.equal(calls, 0);
});

test("rejects the entire report when one account returns incomplete or unexpected results", async () => {
  const valid = report(sources[1].account);
  const cases = [
    [{ ...valid, jobComplete: false }, /Incomplete/],
    [{ ...valid, errors: [{ reason: "internalError" }] }, /Incomplete/],
    [{ ...valid, totalRows: "0", rows: [] }, /Incomplete/],
    [{ ...valid, totalRows: "2", rows: [...valid.rows, ...valid.rows] }, /Incomplete/],
    [{ ...valid, pageToken: "more" }, /Incomplete/],
    [report(sources[0].account), /account or currency/],
    [report(sources[1].account, "80", "USD"), /account or currency/],
    [report(sources[1].account, null), /amount/],
    [report(sources[1].account, "1.5"), /amount/],
    [report(sources[1].account, "9007199254740992"), /amount/],
  ];
  for (const [broken, error] of cases) {
    const request = async url => {
      const source = sourceForUrl(url);
      return Response.json(source === sources[1] ? broken : report(source.account));
    };
    await assert.rejects(geminiCosts({ sources, token, now, request }), error);
  }
});

test("rejects unsafe totals and redacts BigQuery transport errors", async () => {
  const request = async url => Response.json(report(sourceForUrl(url).account, "9007199254740991"));
  await assert.rejects(geminiCosts({ sources, token, now, request }), /billing total/);

  for (const fail of [
    async () => { throw Error(token); },
    async () => Response.json({ error: { message: token } }, { status: 400 }),
    async () => new Response(token),
  ]) {
    await assert.rejects(geminiCosts({ sources, token, now, request: fail }), { message: "Gemini billing query unavailable" });
  }
});

test("runs all three capped jobs under one authorized billing project", async () => {
  let i = 0;
  const jobProject = sources[2].project;
  const request = async (url, opts) => {
    assert.equal(sourceForUrl(url).project, jobProject);
    assert.equal(JSON.parse(opts.body).maximumBytesBilled, "33554432");
    return Response.json(report(sources[i++].account));
  };
  assert.equal((await geminiCosts({sources, token, jobProject, request, now})).current, 303);
  await assert.rejects(geminiCosts({sources, token, jobProject:"unknown", request, now}), /Unknown job project/);
});
