import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { IncidentFeed } from "../dist/incident-feed.js";
import { RailwayAlerts } from "../dist/railway.js";
import { SentryAlerts } from "../dist/sentry-alerts.js";
const minute = 60000,
  hour = 60 * minute;
const start = Date.UTC(2026, 11, 22, 20);
function setup(t, file = ":memory:") {
  const chats = new Set([-1]);
  const feed = new IncidentFeed(file, chats),
    rail = new RailwayAlerts(":memory:", "key", "ws", chats),
    sentry = new SentryAlerts(":memory:", "secret", chats);
  rail.feed = sentry.feed = feed;
  t.after(() => {
    rail.close();
    sentry.close();
    feed.close();
  });
  const calls = [];
  async function send(chat, v, edit, silent) {
    calls.push({ chat, ...v, edit, silent });
    return edit ?? calls.length + 70;
  }
  function rw(type, d, measurement, env = "production") {
    let resource = {
      project: { id: "p", name: "Shop" },
      service: { id: "s", name: "API" },
      workspace: { id: "ws" },
      environment: { id: env, name: env },
    };
    let body = Buffer.from(
      JSON.stringify({
        resource,
        type,
        timestamp: new Date(start + d).toISOString(),
        details: { measurement, threshold: 0.01 },
      }),
    );
    return rail.receiveRailway("key", body, start + d);
  }
  function hook(data, d, resource) {
    const b = Buffer.from(JSON.stringify(data));
    return sentry.receive(
      {
        "sentry-hook-signature": createHmac("sha256", "secret").update(b).digest("hex"),
        "sentry-hook-resource": resource,
      },
      b,
      start + d,
    );
  }
  function traffic(kind, d, env = "production") {
    return hook(
      {
        action: "triggered",
        data: {
          event: {
            issue_id: "1",
            level: "error",
            timestamp: d,
            tags: { traffic_project: "Ship", traffic_service: "api", environment: env },
            message: "LLTraffic1 " + kind + " 310 1 30 30 abcdef123456",
          },
        },
      },
      d,
      "event_alert",
    );
  }
  return { calls, send, rw, traffic, hook, feed, rail, flush: (d) => feed.flush(send, start + d) };
}
test("Railway resource warnings stay out of the group across restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "feed.db");
  const a = setup(t, file);
  a.rw("Monitor.triggered", 0, "NETWORK_TX_GB");
  a.rw("Monitor.triggered", 1, "CPU_USAGE");
  await a.flush(4 * minute);
  assert.equal(a.calls.length, 0);
  await a.flush(5 * minute + 1);
  assert.equal(a.calls.length, 0);
  a.rw("Monitor.resolved", 11 * minute, "NETWORK_TX_GB");
  a.rw("Monitor.resolved", 12 * minute, "CPU_USAGE");
  const b = setup(t, file);
  await b.flush(16 * minute);
  assert.equal(b.calls.length, 0);
});
test("Test environments produce no digest or incident messages", async (t) => {
  const a = setup(t);
  a.rw("Deployment.failed", 0, null, "staging");
  a.rw("Deployment.deployed", 1, null, "staging");
  a.traffic("source", 2, "qa");
  a.traffic("source", 2, "qa");
  a.traffic("normal", 3, "qa");
  a.traffic("test", 4);
  await a.flush(hour - 1);
  assert.equal(a.calls.length, 0);
  await a.flush(hour);
  await a.flush(2 * hour);
  assert.equal(a.calls.length, 0);
});
test("PROD traffic alerts promptly, edits repeats, escalates and reopens after recovery", async (t) => {
  const a = setup(t);
  assert.equal(a.traffic("auth", 0), 202);
  await a.flush(0);
  assert.equal(a.calls[0].silent, false);
  assert.match(a.calls[0].text, /Серия отказов/);
  a.traffic("auth", minute);
  await a.flush(minute);
  assert.equal(a.calls[1].edit, 71);
  a.traffic("distributed", minute+1);
  await a.flush(minute+2);
  assert.equal(a.calls[2].edit, null);
  a.traffic("normal", 3 * minute);
  await a.flush(3 * minute);
  assert.deepEqual(a.calls.slice(3).map(c=>c.edit).sort(), [71,73]);
  for (const c of a.calls.slice(3)) {
    assert.equal(c.silent, true);
    assert.match(c.text, /🟢/);
    assert.doesNotMatch(c.text, /👉/);
  }
  a.traffic("auth", 5 * minute);
  await a.flush(5 * minute);
  assert.equal(a.calls[5].edit, null);
});
test("09:00 Moscow summary survives restart, deduplicates and reports quiet days", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, "feed.db");
  const a = setup(t, file);
  await a.flush(0);
  a.traffic("surge", minute);
  a.traffic("surge", minute);
  a.traffic("auth", minute, "qa");
  await a.flush(minute);
  assert.equal(a.calls.length, 1);
  const b = setup(t, file);
  await b.flush(10 * hour-1);
  assert.equal(b.calls.length, 0);
  await b.flush(10 * hour);
  assert.equal(b.calls[0].silent, true);
  assert.match(b.calls[0].text, /Всплески запросов · 1/);
  assert.match(b.calls[0].text, /Ship · production · api/);
  assert.doesNotMatch(b.calls[0].text, /qa/);
  const c = setup(t, file);
  await c.flush(10*hour+1);
  assert.equal(c.calls.length, 0);
  await c.flush(34*hour);
  assert.match(c.calls[0].text, /не поступало/);
});
test("Persistent crash alerts after grace, recovery during send edits the same card", async (t) => {
  const a = setup(t);
  a.rw("Deployment.crashed", 0);
  await a.feed.flush(async (...args) => {
    a.rw("Deployment.deployed", minute + 2000);
    return a.send(...args);
  }, start + minute);
  await a.flush(minute + 2000);
  assert.equal(a.calls.length, 2);
  assert.match(a.calls[0].text, /КРИТИЧНО/);
  assert.equal(a.calls[1].edit, 71);
  assert.match(a.calls[1].text, /2 с/);
});
test("Sentry critical retries safely then edits on resolution", async (t) => {
  const a = setup(t);
  const metric = { id: "10", identifier: "11", projects: ["App"], alert_rule: { name: "HTTP 5xx" } };
  a.hook({ action: "critical", data: { metric_alert: metric } }, 0, "metric_alert");
  await a.feed.flush(async () => {
    throw Error();
  }, start + minute);
  await a.flush(minute + 29999);
  assert.equal(a.calls.length, 0);
  await a.flush(minute + 30000);
  assert.match(a.calls[0].text, /КРИТИЧНО/);
  a.hook({ action: "resolved", data: { metric_alert: metric } }, 2 * minute, "metric_alert");
  await a.flush(2 * minute);
  assert.equal(a.calls[1].edit, 71);
  assert.match(a.calls[1].text, /ВОССТАНОВЛЕНО/);
});
test("PROD failed deployment is critical and identifies project, service and problem", async (t) => {
  const a = setup(t);
  assert.equal(a.rw("Deployment.failed", 0), 202);
  await a.flush(0);
  assert.equal(a.calls.length, 1);
  assert.match(a.calls[0].text, /Shop · PROD/);
  assert.match(a.calls[0].text, /КРИТИЧНО/);
  assert.match(a.calls[0].text, /Не удалось развернуть новую версию/);
  assert.match(a.calls[0].text, /API/);
});
test("Individual Sentry errors do not reach the critical-only group", async (t) => {
  const a = setup(t);
  assert.equal(a.hook({ action: "triggered", data: { event: {
    issue_id: "42", project: "9", project_slug: "Shop", environment: "production",
    level: "error", title: "HTTP 500",
  } } }, 0, "event_alert"), 204);
  await a.flush(hour);
  assert.equal(a.calls.length, 0);
});
test("Critical Sentry metric for a QA project stays out even if its environment says production", async (t) => {
  const a = setup(t);
  assert.equal(a.hook({ action: "critical", data: { metric_alert: {
    id: "50", identifier: "51", projects: ["bgu-qa"], environment: "production",
  } } }, 0, "metric_alert"), 204);
  await a.flush(minute);
  assert.equal(a.calls.length, 0);
});
test("Sustained egress remains a metric warning, not a critical error", async (t) => {
  const a = setup(t);
  a.rw("Monitor.triggered", 0, "NETWORK_TX_GB");
  a.rw("Monitor.triggered", 3 * minute, "NETWORK_TX_GB");
  await a.flush(15 * minute - 1);
  assert.equal(a.calls.length, 0);
  await a.flush(15 * minute);
  assert.equal(a.calls.length, 0);
});
test("PROD OOM and distributed traffic take priority over test and resource warnings", async (t) => {
  const a = setup(t);
  a.rw("Monitor.triggered", 0, "MEMORY_USAGE_GB");
  a.rw("Deployment.oom_killed", 1);
  a.traffic("source", 2, "dev");
  a.traffic("distributed", 3);
  await a.flush(4);
  assert.equal(a.calls.length, 2);
  assert.match(a.calls[0].text, /КРИТИЧНО/);
  assert.match(a.calls[1].text, /DDoS/);
  await a.flush(5 * minute);
  await a.flush(hour);
  assert.equal(a.calls.length, 2);
});
test("Signed QA events and delivery probes are suppressed, unauthorized input rejected", async (t) => {
  const a = setup(t),
    q = new SentryAlerts(":memory:", "secret", new Set([-1]));
  q.feed = a.feed;
  const saved = [process.env.TRAFFIC_SIGNING_ROOT, process.env.TRAFFIC_ORIGINS];
  t.after(() => {
    q.close();
    for (const [i, k] of ["TRAFFIC_SIGNING_ROOT", "TRAFFIC_ORIGINS"].entries()) {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    }
  });
  process.env.TRAFFIC_SIGNING_ROOT = "fixture";
  process.env.TRAFFIC_ORIGINS = JSON.stringify({ "s/e": ["bgu-qa", "lesson2", "dev"] });
  const key = createHmac("sha256", "fixture").update("traffic-v1/s/e").digest("hex");
  for (const kind of ["test", "source", "normal"]) {
    const b = Buffer.from(
      JSON.stringify({
        origin: "s/e",
        time: start,
        message: "LLTraffic1 " + kind + " 300 1 0 300 123456abcdef",
      }),
    );
    assert.equal(q.receiveTraffic({}, b, start), 401);
    const headers = { "x-traffic-signature": createHmac("sha256", key).update(b).digest("hex") };
    for (let i = 0; i < 2; i++) assert.equal(q.receiveTraffic(headers, b, start), 204);
  }
  await a.flush(hour);
  assert.equal(a.calls.length, 0);
  a.rw("Deployment.deployed", hour);
  q.trafficUrl = origin => a.rail.trafficUrl(origin);
  assert.equal(a.rail.trafficUrl("s/unknown"), undefined);
  process.env.TRAFFIC_ORIGINS = JSON.stringify({ "s/production": ["Shop", "API", "production"] });
  const origin = "s/production";
  const prodKey = createHmac("sha256","fixture").update("traffic-v1/"+origin).digest("hex");
  const body = Buffer.from(JSON.stringify({
    origin, time:start+hour, message:"LLTraffic1 source 302 3 4 300 123456abcdef",
  }));
  const headers = {"x-traffic-signature":createHmac("sha256",prodKey).update(body).digest("hex")};
  for (let i = 0; i < 2; i++) assert.equal(q.receiveTraffic(headers, body, start+hour), 202);
  await a.flush(hour+1);
  assert.equal(a.calls.length, 1);
  assert.match(a.calls[0].text, /Shop · PROD/);
  assert.match(a.calls[0].text, /С одного IP · <b>300/);
  assert.doesNotMatch(a.calls[0].text, /123456abcdef|Срабатываний/);
  assert.equal(a.calls[0].options.reply_markup.inline_keyboard[0][0].url,
    "https://railway.com/project/p/observability?environmentId=production");
});

test("a brief isolated crash or metric disappears, a second crash alerts immediately", async (t) => {
  const a = setup(t);
  const data = { metric_alert: { id: "10", identifier: "11", projects: ["App"] } };
  a.rw("Deployment.crashed", 0);
  a.hook({ action: "critical", data }, 0, "metric_alert");
  await a.flush(15000);
  a.rw("Deployment.deployed", 20000);
  a.hook({ action: "resolved", data }, 24000, "metric_alert");
  await a.flush(minute);
  assert.equal(a.calls.length, 0);
  a.rw("Deployment.crashed", minute + 1);
  await a.flush(minute + 2);
  assert.match(a.calls[0].text, /КРИТИЧНО/);
});
test("duplicate webhooks stay quiet, distinct repeated crashes and OOM alert immediately", async (t) => {
  const a = setup(t);
  a.rw("Deployment.crashed", 0);
  a.rw("Deployment.crashed", 0);
  await a.flush(100);
  assert.equal(a.calls.length, 0);
  a.rw("Deployment.crashed", 1000);
  await a.flush(1001);
  assert.match(a.calls[0].text, /Срабатываний.*2/);
  a.rw("Deployment.oom_killed", 2000);
  await a.flush(2001);
  assert.match(a.calls[1].text, /КРИТИЧНО/);
});

test("09:05 verifies persisted receipts after restart and skips duplicate delivery",async t=>{
  const dir = mkdtempSync(join(tmpdir(), "check-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,"feed.db");
  const a=setup(t,file), due=start+10*hour;
  await a.flush(0);
  a.traffic("auth",minute);
  await a.flush(minute);
  await a.feed.flush(async()=>({id:100,verified:true}),due);
  const b=setup(t,file);
  assert.equal(b.feed.summaryHealth(-1,due).state,"pending");
  await b.feed.flush(b.send,due+5*minute);
  assert.equal(b.feed.summaryHealth(-1,due+5*minute).state,"ok");
  assert.equal(b.feed.summaryHealth(-2,due+5*minute).state,"missing");
  const c=setup(t,file);
  await c.feed.flush(c.send,due+6*minute);
  assert.equal(c.calls.length+b.calls.length,0);
  assert.equal(c.feed.summaryHealth(-1,due+6*minute).state,"ok");
});
test("09:05 retries an unconfirmed summary and verifies the receipt",async t=>{
  const a=setup(t),due=start+10*hour;
  await a.flush(0);
  for(const delta of [0,30000,90000,210000])
    await a.feed.flush(async()=>{throw Error("offline")},due+delta);
  let count=0;
  await a.feed.flush(async()=>{count++;return {id:14,verified:true}},due+5*minute);
  assert.equal(count,1);
  assert.equal(a.feed.summaryHealth(-1,due+5*minute).state,"ok");
});
test("bad receipt sends one warning without resending the acknowledged summary",async t=>{
  const a=setup(t),due=start+10*hour;
  await a.flush(0);
  await a.feed.flush(async()=>({id:71,verified:false}),due);
  await a.feed.flush(a.send,due+5*minute);
  assert.equal(a.feed.summaryHealth(-1,due+5*minute).state,"failed");
  await a.feed.flush(async(...args)=>({id:await a.send(...args),verified:true}),due+6*minute);
  await a.feed.flush(a.send,due+7*minute);
  assert.equal(a.calls.length,1);
  assert.match(a.calls[0].text,/Не совпал/);
  assert.equal(a.feed.summaryHealth(-1,due+7*minute).state,"reported");
});

test("audit detects counter drift and duplicate summaries, repairs missing queue entry",async t=>{
  for(const fault of ["counter","duplicate","missing"]){
    const a=setup(t),due=start+10*hour;
    await a.flush(0);
    a.traffic("source",minute);
    await a.flush(minute);
    await a.feed.flush(async()=>({id:75,verified:true}),due);
    const db=a.feed.db;
    if(fault==="counter") db.prepare("UPDATE quiet SET count=count+1 WHERE kind='source'").run();
    if(fault==="duplicate") db.prepare(`INSERT INTO cards(chat,kind,opened,message)
      SELECT chat,kind,opened,76 FROM cards WHERE kind='traffic-summary'`).run();
    if(fault==="missing") db.prepare("DELETE FROM cards WHERE kind='traffic-summary'").run();
    let retries=0;
    await a.feed.flush(async()=>{retries++;return {id:77,verified:true}},due+5*minute);
    assert.equal(retries,fault==="missing"?1:0);
    assert.equal(a.feed.summaryHealth(-1,due+5*minute).state,fault==="missing"?"ok":"failed");
  }
});
