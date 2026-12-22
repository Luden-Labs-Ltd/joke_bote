import { test } from "node:test";
import assert from "node:assert/strict";
import { TrafficMeter } from "../dist/inbound.js";
import { SentryAlerts } from "../dist/sentry-alerts.js";
import { createHmac } from "node:crypto";

test("single source and authorization failures never expose an address", () => {
  const alerts = [];
  const m = new TrafficMeter((a) => alerts.push(a));
  for (let i = 0; i < 1200; i++) m.observe("192.0.2.1", 401, 100);
  assert.deepEqual(
    alerts.map((a) => a.kind),
    ["auth", "source", "surge"],
  );
  assert.doesNotMatch(JSON.stringify(alerts), /192\.0\.2/);
  m.tick(61000);
  m.tick(121000);
  m.tick(181000);
  assert.equal(alerts.at(-1).kind, "normal");
});
test("distinct sources, bounded memory and no attribution from invalid addresses", () => {
  let alerts = [];
  let m = new TrafficMeter((a) => alerts.push(a));
  for (let i = 0; i < 12000; i++) m.observe("2001:db8::" + i.toString(16), 200, 10);
  assert.equal(alerts.filter((a) => a.kind === "distributed").length, 1);
  assert.ok(m.size <= 4096);
  alerts = [];
  m = new TrafficMeter((a) => alerts.push(a));
  for (let i = 0; i < 1400; i++) m.observe("unknown", 200, 0);
  assert.deepEqual(
    alerts.map((a) => a.kind),
    ["surge"],
  );
});
test("trusted traffic event shows only sanitized counters and test label", async () => {
  const q = new SentryAlerts(":memory:", "abc", new Set([1]));
  const event = {
    issue_id: "12345",
    level: "error",
    message: "LLTraffic1 distributed 1200 81 0 0 -",
    tags: [
      ["traffic_project", "Demo"],
      ["environment", "qa"],
      ["traffic_service", "backend"],
    ],
    user: { email: "private" },
  };
  const b = Buffer.from(JSON.stringify({ action: "triggered", data: { event } }));
  assert.equal(
    q.receive(
      {
        "sentry-hook-resource": "event_alert",
        "sentry-hook-signature": createHmac("sha256", "abc").update(b).digest("hex"),
      },
      b,
    ),
    202,
  );
  let sent = [];
  await q.flush(async (_, text) => sent.push(text));
  q.close();
  assert.match(sent[0], /DDoS/);
  assert.match(sent[0], /1200/);
  assert.match(sent[0], /ТЕСТОВЫЙ/);
  assert.doesNotMatch(sent[0], /private/);
});
test("direct signed messages require registered origin, freshness and valid MAC",async()=>{
 const q=new SentryAlerts(":memory:","abc",new Set([1]));
 process.env.TRAFFIC_SIGNING_ROOT="fixture";
 process.env.TRAFFIC_ORIGINS=JSON.stringify({"s/e":["Demo","api","qa"]});
 const key=createHmac("sha256","fixture").update("traffic-v1/s/e").digest("hex");
 const time=Date.now();
 const body=Buffer.from(JSON.stringify({origin:"s/e",time,message:"LLTraffic1 test 10 1 0 0 -"}));
 const h={"x-traffic-signature":createHmac("sha256",key).update(body).digest("hex")};
 assert.equal(q.receiveTraffic(h,body,time+130000),401);
 assert.equal(q.receiveTraffic(h,Buffer.concat([body,Buffer.from(" ")])),401);
 for(let n=0;n<2;n++)assert.equal(q.receiveTraffic(h,body),202);
 const delivered=[];
 await q.flush(async(_,s)=>delivered.push(s));
 assert.equal(delivered.length,1);
 assert.match(delivered[0],/ТЕСТОВЫЙ СТЕНД/);
 assert.doesNotMatch(delivered[0],/https/);
 q.close();
 delete process.env.TRAFFIC_SIGNING_ROOT;
 delete process.env.TRAFFIC_ORIGINS;
});
